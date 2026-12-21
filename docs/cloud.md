# Cloud workers (P7)

In short: a cloud worker is a container that drains `where: cloud` jobs from the shared queue (DynamoDB), with job
files moving through S3. It runs only when started, then exits when the queue is empty, so it costs nothing idle.
Nothing here is deployed yet: it needs the owner's AWS account.

## How a cloud job travels

```
Mac: harness jobs add render demo --where cloud
        │  snapshot videos/demo → s3://<bucket>/<channel>/<job>/in/...
        ▼
DynamoDB job (queued, where=cloud)
        │
Fargate task (harness worker image)
        │  clone channel repo → npm ci (pinned vp) → claim job → restore inputs
        │  vp render demo (agent run: never spends or publishes)
        │  changed files → s3://<bucket>/<channel>/<job>/out/...
        ▼
Mac: harness jobs fetch <job>      (outputs back into the channel folder)
```

Never uploaded: `.git`, `node_modules`, `.harness`, `.agents`, `.env*`, `.npmrc`, keys (`*.pem`, `id_rsa*`...).
Outputs are capped at 4 GiB per job. Files stream; the job record holds only a manifest key and totals.

- Cloud jobs go only to workers started with `--machine cloud` (fresh checkout). A Mac worker never restores a
  snapshot over the live channel.
- The worker empties each input folder before restoring it, so files deleted on the Mac stay deleted.
- A draining worker waits out a failed job's retry delay (up to 10 min) before it exits.
- The same command already queued for another machine is refused: cancel it first.
- A cloud job must name a video folder, or it is refused.

## Cost (Mumbai, ap-south-1, on-demand, AWS price list of 10 Dec 2026, ₹92/USD)

| Item | Price | Example |
|---|---|---|
| Fargate x86 vCPU | $0.04256 per vCPU-hour | 4 vCPU = $0.170/h |
| Fargate x86 memory | $0.004655 per GB-hour | 8 GB = $0.037/h |
| Worker, 4 vCPU / 8 GB | **$0.21/h ≈ ₹19/h** | 20 renders × 30 min = 10 h ≈ **₹190/month** |
| S3 storage | $0.025 per GB-month | 20 GB of job files ≈ ₹46/month |
| ECR image storage | $0.10 per GB-month | ~2 GB image ≈ ₹18/month |
| DynamoDB on-demand | per request | queue + memory: a few rupees |

ARM is ~44% cheaper per vCPU ($0.02383) but Chrome/Remotion on ARM is untested here. Disk up to 20 GB is included.
Source: `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonECS/current/ap-south-1/index.json`
(and the AmazonS3 / AmazonECR files at the same path).

## Image

Built in two layers so no vp code is copied:

```sh
git clone https://github.com/yashodharpalkuru/video-platform vp && git -C vp checkout a1c730d
docker build -t vp-worker:a1c730d vp/worker                                   # vp's own tools image
docker build -f docker/Dockerfile --build-arg BASE=vp-worker:a1c730d -t harness-worker .
```

CI builds both on every push (job `image`) and checks the worker refuses to start without settings.

## Worker settings (task environment)

| Name | Value |
|---|---|
| `CHANNEL_REPO` | `owner/name` of the channel repo |
| `CHANNEL_REF` | branch or tag (optional) |
| `GITHUB_TOKEN` | secret: read-only token for a private channel repo / GitHub Packages; removed before jobs run |
| `HARNESS_STORE` | `dynamo:<table>@ap-south-1` (same as the Mac's) |
| `HARNESS_BLOBS` | `s3://<bucket>/jobs` (same as the Mac's) |
| `WORKER_FOREVER` | `1` to keep waiting; default drains the queue and exits |

## One-time AWS setup (owner)

<details><summary>Commands</summary>

```sh
R=ap-south-1; A=$(aws sts get-caller-identity --query Account --output text)
aws ecr create-repository --repository-name harness-worker --region $R
aws ecr get-login-password --region $R | docker login --username AWS --password-stdin $A.dkr.ecr.$R.amazonaws.com
docker tag harness-worker $A.dkr.ecr.$R.amazonaws.com/harness-worker:latest
docker push $A.dkr.ecr.$R.amazonaws.com/harness-worker:latest
aws s3 mb s3://<bucket> --region $R
aws s3api put-bucket-lifecycle-configuration --bucket <bucket> --lifecycle-configuration \
  '{"Rules":[{"ID":"expire-jobs","Status":"Enabled","Filter":{"Prefix":"jobs/"},"Expiration":{"Days":14}}]}'
aws ecs create-cluster --cluster-name harness --region $R
aws secretsmanager create-secret --name harness/github-token --secret-string <read-only token> --region $R
# Task definition: 4096 CPU, 8192 MB, image above, env from the table, GITHUB_TOKEN from the secret,
# task role with only the policy below, awslogs to /ecs/harness-worker.
```

Task role policy (least privilege):

```json
{"Version": "2012-10-17", "Statement": [
  {"Effect": "Allow", "Action": ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:Query"],
   "Resource": "arn:aws:dynamodb:ap-south-1:<account>:table/<table>"},
  {"Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject"], "Resource": "arn:aws:s3:::<bucket>/jobs/*"}
]}
```

Start a worker when cloud jobs are queued:

```sh
aws ecs run-task --cluster harness --launch-type FARGATE --task-definition harness-worker \
  --network-configuration 'awsvpcConfiguration={subnets=[<subnet>],securityGroups=[<sg>],assignPublicIp=ENABLED}'
```
</details>

## Rules kept

- Agents may queue cloud jobs (`job_start` with `where: cloud`), but only read/write vp commands: paid, outward and
  owner commands are refused at enqueue, and vp runs with `VP_AGENT_RUN=1` in the worker too.
- Starting a worker is the owner's step (it costs money). No agent tool starts one.
- A worker that dies mid-job loses its lease after 2 minutes; the next worker (Mac or cloud) takes the job over.

## Open

- Not run on real AWS yet. First real run: one `vp render` of examples/minimal, compare output with the Mac's.
- vp also has its own Cloud Run path for single commands (`run:` in channel.yaml, docs/where-work-runs.md in vp).
  The harness worker is the queue consumer; both can coexist. Pick one cloud before scaling.
