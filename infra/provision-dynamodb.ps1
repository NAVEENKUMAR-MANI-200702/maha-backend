param(
    [string]$TableName = "maha-stagingDb",
    [string]$Region = "ap-south-1",
    [string]$EndpointUrl = ""
)

$ErrorActionPreference = "Stop"

$EndpointArgs = @()
if ($EndpointUrl -ne "") {
    $EndpointArgs = @("--endpoint-url", $EndpointUrl)
}

Write-Host "Provisioning DynamoDB table '$TableName' in region '$Region'..."

$KeySchema = '[{"AttributeName":"PK","KeyType":"HASH"},{"AttributeName":"SK","KeyType":"RANGE"}]'
$AttrDefs = '[
  {"AttributeName":"PK","AttributeType":"S"},
  {"AttributeName":"SK","AttributeType":"S"},
  {"AttributeName":"GSI1PK","AttributeType":"S"},
  {"AttributeName":"GSI1SK","AttributeType":"S"},
  {"AttributeName":"GSI2PK","AttributeType":"S"},
  {"AttributeName":"GSI2SK","AttributeType":"S"},
  {"AttributeName":"GSI3PK","AttributeType":"S"},
  {"AttributeName":"GSI3SK","AttributeType":"S"}
]'
$GSIs = '[
  {
    "IndexName":"GSI1",
    "KeySchema":[{"AttributeName":"GSI1PK","KeyType":"HASH"},{"AttributeName":"GSI1SK","KeyType":"RANGE"}],
    "Projection":{"ProjectionType":"ALL"}
  },
  {
    "IndexName":"GSI2",
    "KeySchema":[{"AttributeName":"GSI2PK","KeyType":"HASH"},{"AttributeName":"GSI2SK","KeyType":"RANGE"}],
    "Projection":{"ProjectionType":"ALL"}
  },
  {
    "IndexName":"GSI3",
    "KeySchema":[{"AttributeName":"GSI3PK","KeyType":"HASH"},{"AttributeName":"GSI3SK","KeyType":"RANGE"}],
    "Projection":{"ProjectionType":"ALL"}
  }
]'

aws dynamodb create-table `
    --table-name $TableName `
    --region $Region `
    @EndpointArgs `
    --billing-mode PAY_PER_REQUEST `
    --attribute-definitions $AttrDefs `
    --key-schema $KeySchema `
    --global-secondary-indexes $GSIs

if ($LASTEXITCODE -ne 0) {
    throw "Failed to create DynamoDB table $TableName"
}

Write-Host "Waiting for table '$TableName' to become ACTIVE..."
aws dynamodb wait table-exists --table-name $TableName --region $Region @EndpointArgs

Write-Host "Enabling TTL on attribute 'ttl' for OTP & rate-limit expiration..."
aws dynamodb update-time-to-live `
    --table-name $TableName `
    --region $Region `
    @EndpointArgs `
    --time-to-live-specification "Enabled=true,AttributeName=ttl"

if ($EndpointUrl -eq "") {
    Write-Host "Enabling Point-in-Time Recovery (PITR) on '$TableName'..."
    aws dynamodb update-continuous-backups `
        --table-name $TableName `
        --region $Region `
        --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true
}

Write-Host "DynamoDB table '$TableName' provisioned successfully."
