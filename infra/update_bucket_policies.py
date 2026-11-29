#!/usr/bin/env python3
"""Cap nhat bucket policy cho 2 bucket S3 frontend/anh.

CloudFormation khong the "adopt" bucket policy da ton tai, nen policy nam ngoai
stack edge va duoc quan ly bang script nay.

Dung:
  # ca distribution moi va cu (trong luc chuyen doi)
  python infra/update_bucket_policies.py E_NEW E_OLD

  # chi distribution moi (sau khi xoa distribution cu)
  python infra/update_bucket_policies.py E_NEW

Moi distribution duoc cap 1 statement rieng, chi cho phep s3:GetObject tren
dung bucket va dung distribution do (dieu kien AWS:SourceArn).
"""

import json
import subprocess
import sys

ACCOUNT = "602316870279"
REGION = "ap-southeast-1"
BUCKETS = [
    "notecollab-frontend-602316870279",
    "notecollab-images-dev-602316870279",
]


def policy(bucket: str, dist_ids: list[str]) -> dict:
    return {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Sid": f"AllowCloudFront{dist_id}",
                "Effect": "Allow",
                "Principal": {"Service": "cloudfront.amazonaws.com"},
                "Action": "s3:GetObject",
                "Resource": f"arn:aws:s3:::{bucket}/*",
                "Condition": {
                    "StringEquals": {
                        "AWS:SourceArn": (
                            f"arn:aws:cloudfront::{ACCOUNT}:distribution/{dist_id}"
                        )
                    }
                },
            }
            for dist_id in dist_ids
        ],
    }


def main() -> None:
    dist_ids = [x for x in sys.argv[1:] if x]
    if not dist_ids:
        sys.exit(
            "usage: python infra/update_bucket_policies.py <dist-id> [dist-id-cu]"
        )

    for bucket in BUCKETS:
        subprocess.run(
            [
                "aws",
                "s3api",
                "put-bucket-policy",
                "--bucket",
                bucket,
                "--policy",
                json.dumps(policy(bucket, dist_ids)),
                "--region",
                REGION,
            ],
            check=True,
        )
        print(f"updated {bucket} -> {', '.join(dist_ids)}")


if __name__ == "__main__":
    main()
