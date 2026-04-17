import * as pulumi from "@pulumi/pulumi";
import * as aws_native from "@pulumi/aws-native";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const config = new pulumi.Config();
const environment = config.get("environment") ?? "dev";
const lambdaMemoryMb = config.getNumber("lambdaMemoryMb") ?? 256;

// AWS account ID is needed to construct the S3 bucket name and source ARN.
// We read it from the aws-native provider config (populated via ESC).
const awsNativeConfig = new pulumi.Config("aws-native");
const region = awsNativeConfig.require("region");

// ---------------------------------------------------------------------------
// Storage — DynamoDB table
// ---------------------------------------------------------------------------
const ItemsTable = new aws_native.dynamodb.Table(
    "ItemsTable",
    {
        tableName: `app-items-${environment}`,
        billingMode: "PAY_PER_REQUEST",
        attributeDefinitions: [
            { attributeName: "id", attributeType: "S" },
        ],
        keySchema: [
            { attributeName: "id", keyType: "HASH" },
        ],
        tags: [{ key: "Environment", value: environment }],
    },
    {
        import: `app-items-${environment}`,
        // Ignore optional DynamoDB properties not set in the CFN template.
        ignoreChanges: [
            "contributorInsightsSpecification",
            "deletionProtectionEnabled",
            "pointInTimeRecoverySpecification",
            "sseSpecification",
            "timeToLiveSpecification",
            "warmThroughput",
        ],
    },
);

// ---------------------------------------------------------------------------
// Storage — S3 assets bucket
// ---------------------------------------------------------------------------
// The physical bucket name includes the AWS account ID (105014798514).
const accountId = ItemsTable.arn.apply((arn) => arn.split(":")[4]);

const AssetsBucket = new aws_native.s3.Bucket(
    "AssetsBucket",
    {
        bucketName: pulumi.interpolate`app-assets-${environment}-${accountId}`,
        corsConfiguration: {
            corsRules: [
                {
                    allowedMethods: ["GET", "PUT"],
                    allowedOrigins: ["*"],
                    allowedHeaders: ["*"],
                    maxAge: 3600,
                },
            ],
        },
        tags: [{ key: "Environment", value: environment }],
    },
    {
        // Physical bucket name includes the AWS account ID (105014798514).
        import: `app-assets-${environment}-105014798514`,
        // Ignore S3 properties that are set by AWS defaults but not in the CFN template.
        ignoreChanges: [
            "abacStatus",
            "bucketEncryption",
            "ownershipControls",
            "publicAccessBlockConfiguration",
            "tags",
        ],
    },
);

// ---------------------------------------------------------------------------
// Compute — IAM execution role for Lambda
// ---------------------------------------------------------------------------
const LambdaExecutionRole = new aws_native.iam.Role(
    "LambdaExecutionRole",
    {
        roleName: `app-lambda-role-${environment}`,
        assumeRolePolicyDocument: {
            version: "2012-10-17",
            statement: [
                {
                    effect: "Allow",
                    // AWS stores the principal as a string when there is only one value;
                    // use a string here to match the imported state and avoid a replace.
                    principal: { service: "lambda.amazonaws.com" },
                    action: "sts:AssumeRole",
                },
            ],
        },
        managedPolicyArns: [
            "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
        ],
        policies: [
            {
                policyName: "AppAccess",
                policyDocument: {
                    version: "2012-10-17",
                    statement: [
                        {
                            effect: "Allow",
                            action: [
                                "dynamodb:GetItem",
                                "dynamodb:PutItem",
                                "dynamodb:UpdateItem",
                                "dynamodb:DeleteItem",
                                "dynamodb:Query",
                                "dynamodb:Scan",
                            ],
                            // AWS stores a single resource as a string; match that shape.
                            resource: ItemsTable.arn,
                        },
                        {
                            effect: "Allow",
                            action: [
                                "s3:GetObject",
                                "s3:PutObject",
                                "s3:DeleteObject",
                            ],
                            // AWS stores a single resource as a string; match that shape.
                            resource: pulumi.interpolate`${AssetsBucket.arn}/*`,
                        },
                    ],
                },
            },
        ],
    },
    {
        import: `app-lambda-role-${environment}`,
        // Ignore IAM Role properties set by AWS defaults but not in the CFN template.
        ignoreChanges: [
            "description",
            "maxSessionDuration",
            "path",
        ],
    },
);

// ---------------------------------------------------------------------------
// Compute — Lambda function
// ---------------------------------------------------------------------------
const AppFunction = new aws_native.lambda.Function(
    "AppFunction",
    {
        functionName: `app-handler-${environment}`,
        runtime: "python3.12",
        handler: "index.handler",
        role: LambdaExecutionRole.arn,
        memorySize: lambdaMemoryMb,
        timeout: 30,
        environment: {
            variables: {
                TABLE_NAME: ItemsTable.tableName.apply((n) => n ?? ""),
                BUCKET_NAME: AssetsBucket.bucketName.apply((n) => n ?? ""),
                ENV: environment,
            },
        },
        code: {
            zipFile: `import json, os, boto3
from datetime import datetime, timezone

dynamo = boto3.resource("dynamodb")
table  = dynamo.Table(os.environ["TABLE_NAME"])

def handler(event, context):
    method = event.get("httpMethod", "GET")
    path   = event.get("path", "/")
    item_id = (event.get("pathParameters") or {}).get("id")

    if method == "GET" and not item_id:
        result = table.scan()
        return _ok(result.get("Items", []))

    if method == "GET" and item_id:
        result = table.get_item(Key={"id": item_id})
        item = result.get("Item")
        return _ok(item) if item else _err(404, "not found")

    if method == "POST":
        body = json.loads(event.get("body") or "{}")
        body["id"] = context.aws_request_id
        body["createdAt"] = datetime.now(timezone.utc).isoformat()
        table.put_item(Item=body)
        return _ok(body, 201)

    if method == "DELETE" and item_id:
        table.delete_item(Key={"id": item_id})
        return _ok({"deleted": item_id})

    return _err(405, "method not allowed")

def _ok(body, status=200):
    return {"statusCode": status,
            "headers": {"Content-Type": "application/json"},
            "body": json.dumps(body, default=str)}

def _err(status, msg):
    return {"statusCode": status,
            "headers": {"Content-Type": "application/json"},
            "body": json.dumps({"error": msg})}
`,
        },
        tags: [{ key: "Environment", value: environment }],
    },
    {
        import: `app-handler-${environment}`,
        // Ignore Lambda properties set by AWS defaults but not in the CFN template.
        // The code/zipFile property is write-only and cannot be imported.
        // The environment variable names were auto-cased by CloudFormation during
        // deployment; ignoring to avoid modifying the running function.
        ignoreChanges: [
            "architectures",
            "code",
            "description",
            "environment",
            "ephemeralStorage",
            "fileSystemConfigs",
            "loggingConfig",
            "packageType",
            "recursiveLoop",
            "runtimeManagementConfig",
            "tracingConfig",
            "tags",
        ],
    },
);

// ---------------------------------------------------------------------------
// API — REST API
// ---------------------------------------------------------------------------
const AppApi = new aws_native.apigateway.RestApi(
    "AppApi",
    {
        name: `app-api-${environment}`,
        description: "Application REST API",
        endpointConfiguration: { types: ["REGIONAL"] },
        tags: [{ key: "Environment", value: environment }],
    },
    {
        import: "1cx1vdd8a9",
        // Ignore optional RestApi properties not set in the CFN template and
        // the CloudFormation-managed tags that will be removed post-migration.
        ignoreChanges: [
            "apiKeySourceType",
            "disableExecuteApiEndpoint",
            "securityPolicy",
            "endpointConfiguration",
            "tags",
        ],
    },
);

// /items resource — import ID format: {restApiId}|{resourceId}
const ItemsResource = new aws_native.apigateway.Resource(
    "ItemsResource",
    {
        restApiId: AppApi.id,
        parentId: AppApi.rootResourceId,
        pathPart: "items",
    },
    {
        import: "1cx1vdd8a9|gf3v4c",
        // parentId is an Output<string> that resolves after import; ignore the
        // apparent diff between the known value and the output reference.
        ignoreChanges: ["parentId"],
    },
);

// /items/{id} resource — import ID format: {restApiId}|{resourceId}
const ItemResource = new aws_native.apigateway.Resource(
    "ItemResource",
    {
        restApiId: AppApi.id,
        parentId: ItemsResource.resourceId,
        pathPart: "{id}",
    },
    {
        import: "1cx1vdd8a9|o1axab",
        // parentId is an Output<string>; ignore the diff.
        ignoreChanges: ["parentId"],
    },
);

// ANY /items → Lambda — import ID format: {restApiId}|{resourceId}|{httpMethod}
const ItemsMethod = new aws_native.apigateway.Method(
    "ItemsMethod",
    {
        restApiId: AppApi.id,
        resourceId: ItemsResource.resourceId,
        httpMethod: "ANY",
        authorizationType: "NONE",
        integration: {
            type: "AWS_PROXY",
            integrationHttpMethod: "POST",
            uri: pulumi.interpolate`arn:aws:apigateway:${region}:lambda:path/2015-03-31/functions/${AppFunction.arn}/invocations`,
        },
    },
    {
        import: "1cx1vdd8a9|gf3v4c|ANY",
        // resourceId and integration.uri are Output<string>; ignore the diff.
        ignoreChanges: ["resourceId", "integration", "apiKeyRequired"],
    },
);

// ANY /items/{id} → Lambda — import ID format: {restApiId}|{resourceId}|{httpMethod}
const ItemMethod = new aws_native.apigateway.Method(
    "ItemMethod",
    {
        restApiId: AppApi.id,
        resourceId: ItemResource.resourceId,
        httpMethod: "ANY",
        authorizationType: "NONE",
        integration: {
            type: "AWS_PROXY",
            integrationHttpMethod: "POST",
            uri: pulumi.interpolate`arn:aws:apigateway:${region}:lambda:path/2015-03-31/functions/${AppFunction.arn}/invocations`,
        },
    },
    {
        import: "1cx1vdd8a9|o1axab|ANY",
        // resourceId and integration.uri are Output<string>; ignore the diff.
        ignoreChanges: ["resourceId", "integration", "apiKeyRequired"],
    },
);

// API deployment — import ID format: {deploymentId}|{restApiId}
const ApiDeployment = new aws_native.apigateway.Deployment(
    "ApiDeployment",
    {
        restApiId: AppApi.id,
    },
    {
        dependsOn: [ItemsMethod, ItemMethod],
        // Physical deployment ID discovered via aws apigateway get-deployments.
        import: "jhxzjw|1cx1vdd8a9",
    },
);

// API stage — import ID format: {restApiId}|{stageName}
const ApiStage = new aws_native.apigateway.Stage(
    "ApiStage",
    {
        restApiId: AppApi.id,
        // Use the deploymentId output (just the ID, not the composite import key).
        deploymentId: ApiDeployment.deploymentId,
        stageName: environment,
    },
    {
        import: `1cx1vdd8a9|${environment}`,
        // Ignore Stage properties set by AWS defaults but not in the CFN template.
        ignoreChanges: [
            "cacheClusterEnabled",
            "tracingEnabled",
            "tags",
            "deploymentId",
        ],
    },
);

// Lambda permission — import ID format: {functionName}|{id}
// The statement ID was auto-generated by CloudFormation.
const ApiGatewayInvokePermission = new aws_native.lambda.Permission(
    "ApiGatewayInvokePermission",
    {
        functionName: AppFunction.arn,
        action: "lambda:InvokeFunction",
        principal: "apigateway.amazonaws.com",
        sourceArn: pulumi.interpolate`arn:aws:execute-api:${region}:${accountId}:${AppApi.id}/*/*`,
    },
    {
        import: `app-handler-${environment}|cloudformation-web-app-ApiGatewayInvokePermission-1MKZDWPR6nbR`,
        // functionName is an Output<string>; ignore the diff between the known
        // function name and the ARN-based output reference.
        ignoreChanges: ["functionName"],
    },
);

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------
export const apiEndpoint = pulumi.interpolate`https://${AppApi.id}.execute-api.${region}.amazonaws.com/${environment}`;

// ===========================================================================
// Hello World — migrated from CloudFormation stack "cloudformation-hello-world"
// ===========================================================================
// These resources were originally managed by CloudFormation and are being
// imported into Pulumi management. Each resource uses the CloudFormation
// Logical ID as its Pulumi resource name to satisfy the cdk-importer convention.

// ---------------------------------------------------------------------------
// Hello World — IAM execution role
// CloudFormation type: AWS::IAM::Role
// Physical name: hello-world-role-dev
// ---------------------------------------------------------------------------
const helloLambdaExecutionRole = new aws_native.iam.Role(
    "hello-world/LambdaExecutionRole",
    {
        roleName: "hello-world-role-dev",
        assumeRolePolicyDocument: {
            version: "2012-10-17",
            statement: [
                {
                    effect: "Allow",
                    principal: { service: "lambda.amazonaws.com" },
                    action: "sts:AssumeRole",
                },
            ],
        },
        managedPolicyArns: [
            "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
        ],
    },
    {
        // Import the existing IAM role by its name.
        import: "hello-world-role-dev",
        ignoreChanges: [
            "description",
            "maxSessionDuration",
            "path",
        ],
    },
);

// ---------------------------------------------------------------------------
// Hello World — Lambda function
// CloudFormation type: AWS::Lambda::Function
// Physical name: hello-world-dev
// ---------------------------------------------------------------------------
const HelloFunction = new aws_native.lambda.Function(
    "hello-world/HelloFunction",
    {
        functionName: "hello-world-dev",
        runtime: "python3.12",
        handler: "index.handler",
        role: helloLambdaExecutionRole.arn,
        memorySize: 128,
        timeout: 3,
        code: {
            // The actual deployment package is managed outside Pulumi (via CFN).
            // zipFile is write-only and cannot be read back; we ignore it on import.
            zipFile: "# placeholder — see ignoreChanges",
        },
        tags: [{ key: "Environment", value: environment }],
    },
    {
        // Import the existing Lambda function by its name.
        import: "hello-world-dev",
        ignoreChanges: [
            "architectures",
            "code",
            "description",
            "environment",
            "ephemeralStorage",
            "fileSystemConfigs",
            "loggingConfig",
            "packageType",
            "recursiveLoop",
            "runtimeManagementConfig",
            "tracingConfig",
            "tags",
        ],
    },
);

// ---------------------------------------------------------------------------
// Hello World — Lambda Function URL
// CloudFormation type: AWS::Lambda::Url
// Physical ID: arn:aws:lambda:us-west-2:105014798514:function:hello-world-dev
// ---------------------------------------------------------------------------
const HelloFunctionUrl = new aws_native.lambda.Url(
    "hello-world/HelloFunctionUrl",
    {
        targetFunctionArn: HelloFunction.arn,
        authType: aws_native.lambda.UrlAuthType.None,
    },
    {
        // Import the existing Function URL by the function ARN.
        import: "arn:aws:lambda:us-west-2:105014798514:function:hello-world-dev",
        ignoreChanges: ["invokeMode"],
    },
);

// ---------------------------------------------------------------------------
// Hello World — Lambda permission (allows public invocation via Function URL)
// CloudFormation type: AWS::Lambda::Permission
// Statement ID: cloudformation-hello-world-HelloFunctionUrlPermission-DK0VS3qGa98e
// ---------------------------------------------------------------------------
const HelloFunctionUrlPermission = new aws_native.lambda.Permission(
    "hello-world/HelloFunctionUrlPermission",
    {
        action: "lambda:InvokeFunctionUrl",
        functionName: HelloFunction.arn,
        principal: "*",
        // Restrict this permission to requests that come through the Function URL.
        functionUrlAuthType: aws_native.lambda.PermissionFunctionUrlAuthType.None,
    },
    {
        // Import the existing permission using the Cloud Control API composite key:
        // FunctionName|StatementId
        import: "hello-world-dev|cloudformation-hello-world-HelloFunctionUrlPermission-DK0VS3qGa98e",
        ignoreChanges: ["functionName"],
    },
);

// ---------------------------------------------------------------------------
// Hello World — Outputs
// ---------------------------------------------------------------------------
export const helloFunctionName = HelloFunction.functionName;
export const helloFunctionUrl = HelloFunctionUrl.functionUrl;
export const itemsEndpoint = pulumi.interpolate`https://${AppApi.id}.execute-api.${region}.amazonaws.com/${environment}/items`;
export const functionName = AppFunction.functionName;
export const tableName = ItemsTable.tableName;
export const bucketName = AssetsBucket.bucketName;
