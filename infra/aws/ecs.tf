resource "aws_ecr_repository" "repo" {
  for_each             = toset(["api", "worker", "runner"])
  name                 = "bunyaad/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration {
    scan_on_push = true
  }
  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = aws_kms_key.main.arn
  }
}

resource "aws_ecr_lifecycle_policy" "keep" {
  for_each   = aws_ecr_repository.repo
  repository = each.value.name
  policy = jsonencode({ rules = [{ rulePriority = 1, description = "keep last 30 images",
  selection = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 30 }, action = { type = "expire" } }] })
}

resource "aws_ecs_cluster" "main" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

resource "aws_cloudwatch_log_group" "svc" {
  for_each          = toset(["api", "worker", "runner"])
  name              = "/bunyaad/${var.environment}/${each.key}"
  retention_in_days = 30
}

# ---- IAM: one execution role (pull images, read secrets); task roles kept minimal
data "aws_iam_policy_document" "ecs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "exec" {
  name               = "${local.name}-ecs-exec"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_iam_role_policy_attachment" "exec" {
  role       = aws_iam_role.exec.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# Runner tasks get their own execution role: pull the image and write logs, nothing else. The shared
# execution role can read Bunyaad's secrets (to inject them into api/worker); runners must not use it.
resource "aws_iam_role" "runner_exec" {
  name               = "${local.name}-runner-exec"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_iam_role_policy_attachment" "runner_exec" {
  role       = aws_iam_role.runner_exec.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "exec_secrets" {
  role = aws_iam_role.exec.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"],
      Resource = [aws_secretsmanager_secret.core.arn, aws_secretsmanager_secret.integrations.arn, aws_db_instance.main.master_user_secret[0].secret_arn] },
      { Effect = "Allow", Action = ["kms:Decrypt"], Resource = [aws_kms_key.main.arn] }
    ]
  })
}

resource "aws_iam_role" "api" {
  name               = "${local.name}-api"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_iam_role" "worker" {
  name               = "${local.name}-worker"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

# The worker may start runner tasks (and nothing else of note) and read public AWS prices.
resource "aws_iam_role_policy" "worker" {
  role = aws_iam_role.worker.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["ecs:RunTask"], Resource = [replace(aws_ecs_task_definition.runner.arn, "/:\\d+$/", ":*")],
      Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.main.arn } } },
      { Effect = "Allow", Action = ["ecs:TagResource"], Resource = ["*"], Condition = { StringEquals = { "ecs:CreateAction" = "RunTask" } } },
      { Effect = "Allow", Action = ["iam:PassRole"], Resource = [aws_iam_role.runner_exec.arn, aws_iam_role.runner.arn],
      Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } } },
      { Effect = "Allow", Action = ["pricing:GetProducts"], Resource = ["*"] }
    ]
  })
}

# Runner tasks get no AWS permissions of Bunyaad's: they act only with the customer's OIDC role.
resource "aws_iam_role" "runner" {
  name               = "${local.name}-runner"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

locals {
  repo      = { for k, r in aws_ecr_repository.repo : k => "${r.repository_url}:${var.image_tag}" }
  db_secret = aws_db_instance.main.master_user_secret[0].secret_arn
  common_env = [
    { name = "NODE_ENV", value = "production" },
    { name = "PUBLIC_URL", value = "https://${var.domain_name}" },
    { name = "DB_HOST", value = aws_db_instance.main.address },
    { name = "DB_NAME", value = "bunyaad" },
    { name = "DB_SSL_CA", value = "/app/rds-ca.pem" },
    { name = "EMAIL_PROVIDER", value = "resend" },
    { name = "EMAIL_FROM", value = "Bunyaad <no-reply@${var.domain_name}>" },
    { name = "PADDLE_ENV", value = "production" },
  ]
  core_keys = ["MASTER_KEY", "OIDC_PRIVATE_KEY", "APP_DB_PASSWORD"]
  integration_keys = ["RESEND_API_KEY", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_PRIVATE_KEY",
  "PADDLE_CLIENT_TOKEN", "PADDLE_API_KEY", "PADDLE_WEBHOOK_SECRET", "PADDLE_PRICE_TEAM_MONTH", "PADDLE_PRICE_BUSINESS_MONTH", "GCP_API_KEY", "DO_TOKEN"]
  common_secrets = concat(
    [{ name = "DB_USER", valueFrom = "${local.db_secret}:username::" }, { name = "DB_PASSWORD", valueFrom = "${local.db_secret}:password::" }],
    [for k in local.core_keys : { name = k, valueFrom = "${aws_secretsmanager_secret.core.arn}:${k}::" }],
    [for k in local.integration_keys : { name = k, valueFrom = "${aws_secretsmanager_secret.integrations.arn}:${k}::" }],
  )
  log = { for k in ["api", "worker", "runner"] : k => {
    logDriver = "awslogs"
    options   = { "awslogs-group" = aws_cloudwatch_log_group.svc[k].name, "awslogs-region" = var.region, "awslogs-stream-prefix" = k }
  } }
}

resource "aws_ecs_task_definition" "api" {
  family                   = "${local.name}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.exec.arn
  task_role_arn            = aws_iam_role.api.arn
  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }
  container_definitions = jsonencode([{
    name         = "api", image = local.repo.api, essential = true, readonlyRootFilesystem = false
    portMappings = [{ containerPort = 8080, protocol = "tcp" }]
    environment  = local.common_env, secrets = local.common_secrets, logConfiguration = local.log.api
    healthCheck  = { command = ["CMD-SHELL", "wget -qO /dev/null http://127.0.0.1:8080/healthz || exit 1"], interval = 30, timeout = 5, retries = 3, startPeriod = 30 }
  }])
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "${local.name}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.exec.arn
  task_role_arn            = aws_iam_role.worker.arn
  container_definitions = jsonencode([{
    name = "worker", image = local.repo.worker, essential = true
    environment = concat(local.common_env, [
      { name = "RUNNER_MODE", value = "ecs" },
      { name = "ECS_CLUSTER", value = aws_ecs_cluster.main.name },
      { name = "RUNNER_TASK_DEFINITION", value = aws_ecs_task_definition.runner.family },
      { name = "RUNNER_SUBNETS", value = join(",", aws_subnet.runners[*].id) },
      { name = "RUNNER_SECURITY_GROUPS", value = aws_security_group.runner.id },
    ])
    secrets = local.common_secrets, logConfiguration = local.log.worker
  }])
}

# One task per customer run. It receives only a one-run token; no Bunyaad secrets.
resource "aws_ecs_task_definition" "runner" {
  family                   = "${local.name}-runner"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 1024
  memory                   = 2048
  execution_role_arn       = aws_iam_role.runner_exec.arn
  task_role_arn            = aws_iam_role.runner.arn
  ephemeral_storage {
    size_in_gib = 30
  }
  volume {
    name = "work"
  }
  container_definitions = jsonencode([{
    # Agent as root with only CHOWN/SETUID/SETGID/KILL; it runs OpenTofu as uid 1000 (runner-task.ts).
    name = "runner", image = local.repo.runner, essential = true, user = "0"
    environment = [{ name = "NODE_ENV", value = "production" }, { name = "HOME", value = "/tmp" }, { name = "JOB_CONTAINER", value = "1" },
    { name = "RUN_TIMEOUT_MIN", value = tostring(var.run_timeout_min) }]
    logConfiguration       = local.log.runner
    readonlyRootFilesystem = true
    mountPoints            = [{ sourceVolume = "work", containerPath = "/tmp" }]
    stopTimeout            = 30
    linuxParameters = { initProcessEnabled = true, capabilities = { drop = ["AUDIT_WRITE", "DAC_OVERRIDE", "FOWNER", "FSETID",
    "MKNOD", "NET_BIND_SERVICE", "NET_RAW", "SETFCAP", "SETPCAP", "SYS_CHROOT"] } }
  }])
}

resource "aws_ecs_service" "api" {
  name                   = "api"
  cluster                = aws_ecs_cluster.main.id
  task_definition        = aws_ecs_task_definition.api.arn
  desired_count          = var.api_count
  launch_type            = "FARGATE"
  enable_execute_command = false
  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.app.id]
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = 8080
  }
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  depends_on = [aws_lb_listener.https]
}

resource "aws_ecs_service" "worker" {
  name            = "worker"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.worker.arn
  desired_count   = 1
  launch_type     = "FARGATE"
  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.app.id]
  }
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
}

resource "aws_appautoscaling_target" "api" {
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.api.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.api_count
  max_capacity       = 10
}

resource "aws_appautoscaling_policy" "api_cpu" {
  name               = "cpu-60"
  service_namespace  = "ecs"
  resource_id        = aws_appautoscaling_target.api.resource_id
  scalable_dimension = aws_appautoscaling_target.api.scalable_dimension
  policy_type        = "TargetTrackingScaling"
  target_tracking_scaling_policy_configuration {
    target_value = 60
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}
