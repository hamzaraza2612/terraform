# Secrets the containers read at start. Values are generated here; integration keys are filled in later.
resource "random_password" "app_db" {
  length  = 32
  special = false
}

resource "random_bytes" "master_key" {
  length = 32
}

resource "tls_private_key" "oidc" {
  algorithm = "RSA"
  rsa_bits  = 2048
}

resource "aws_secretsmanager_secret" "core" {
  name       = "${local.name}/core"
  kms_key_id = aws_kms_key.main.arn
}

resource "aws_secretsmanager_secret_version" "core" {
  secret_id = aws_secretsmanager_secret.core.id
  secret_string = jsonencode({
    MASTER_KEY       = random_bytes.master_key.base64
    OIDC_PRIVATE_KEY = tls_private_key.oidc.private_key_pem_pkcs8
    APP_DB_PASSWORD  = random_password.app_db.result
  })
}

# Fill these in the console or CLI after the first apply; OpenTofu does not overwrite them.
resource "aws_secretsmanager_secret" "integrations" {
  name       = "${local.name}/integrations"
  kms_key_id = aws_kms_key.main.arn
}

resource "aws_secretsmanager_secret_version" "integrations" {
  secret_id = aws_secretsmanager_secret.integrations.id
  secret_string = jsonencode({
    RESEND_API_KEY          = "", GITHUB_CLIENT_ID = "", GITHUB_CLIENT_SECRET = "", GITHUB_APP_ID = "", GITHUB_APP_SLUG = "",
    GITHUB_APP_PRIVATE_KEY  = "", PADDLE_CLIENT_TOKEN = "", PADDLE_API_KEY = "", PADDLE_WEBHOOK_SECRET = "",
    PADDLE_PRICE_TEAM_MONTH = "", PADDLE_PRICE_BUSINESS_MONTH = "",
    GCP_API_KEY             = "", DO_TOKEN = ""
  })
  lifecycle {
    ignore_changes = [secret_string]
  }
}
