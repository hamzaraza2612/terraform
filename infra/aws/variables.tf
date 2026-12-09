variable "region" {
  type    = string
  default = "us-east-1"
}

variable "environment" {
  type    = string
  default = "prod"
}

variable "domain_name" {
  description = "Public hostname of the app, e.g. app.bunyaad.dev"
  type        = string
}

variable "route53_zone_id" {
  description = "Route 53 hosted zone for domain_name. Leave empty to create the DNS records yourself."
  type        = string
  default     = ""
}

variable "image_tag" {
  description = "Container image tag to run (set by CI)"
  type        = string
  default     = "latest"
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.small"
}

variable "db_multi_az" {
  description = "Standby database in a second zone. Turn on once paying customers depend on it."
  type        = bool
  default     = false
}

variable "api_count" {
  type    = number
  default = 2
}

variable "alert_email" {
  description = "Where alarms are sent"
  type        = string
}

variable "run_timeout_min" {
  description = "Hard limit for one plan or apply run, in minutes (runner task and reaper)"
  type        = number
  default     = 60
}
