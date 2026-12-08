terraform {
  required_version = ">= 1.8"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 5.80" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
    tls    = { source = "hashicorp/tls", version = "~> 4.0" }
  }
  # State for Bunyaad's own infrastructure. Create the bucket once by hand (see README), then:
  # tofu init -backend-config="bucket=<your-state-bucket>" -backend-config="region=us-east-1"
  backend "s3" {
    key          = "bunyaad/prod.tfstate"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { project = "bunyaad", environment = var.environment, managed_by = "opentofu" }
  }
}
