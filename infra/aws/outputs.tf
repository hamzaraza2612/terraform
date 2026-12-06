output "url" {
  value = "https://${var.domain_name}"
}

output "load_balancer_dns" {
  description = "Point your domain here (CNAME/alias) if Route 53 is not used"
  value       = aws_lb.main.dns_name
}

output "certificate_validation_records" {
  description = "Add these DNS records to validate the TLS certificate if Route 53 is not used"
  value       = [for o in aws_acm_certificate.app.domain_validation_options : { name = o.resource_record_name, type = o.resource_record_type, value = o.resource_record_value }]
}

output "ecr_repositories" {
  value = { for k, r in aws_ecr_repository.repo : k => r.repository_url }
}

output "integrations_secret" {
  description = "Fill in GitHub, Paddle, email and pricing keys here"
  value       = aws_secretsmanager_secret.integrations.name
}

output "ecs_cluster" {
  value = aws_ecs_cluster.main.name
}
