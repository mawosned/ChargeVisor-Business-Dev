"""Validate observed JSON responses against the mobile contract. Synthetic sessions only."""
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

import yaml
from jsonschema import Draft202012Validator

spec = yaml.safe_load(Path("docs/api/blitz-v1.openapi.yaml").read_text())
validator = Draft202012Validator(spec)
observations = json.load(sys.stdin)
paths = sorted(spec["paths"], key=lambda path: path.count("{"))
tested = set()
for item in observations:
    path = "/api/blitz/v1/" + urlsplit(item["path"]).path
    template = next(p for p in paths if re.fullmatch(re.sub(r"{\w+}", "[^/]+", p), path))
    operation = spec["paths"][template][item["method"].lower()]
    response = operation["responses"][str(item["status"])]
    if "$ref" in response:
        response = spec["components"]["responses"][response["$ref"].split("/")[-1]]
    schema = response["content"]["application/json"]["schema"]
    errors = list(validator.evolve(schema=schema).iter_errors(item["data"]))
    if errors:
        # Never print token or credential values.
        raise AssertionError((template, item["method"], errors[0].json_path, errors[0].validator))
    tested.add(operation["operationId"])
print(f"{len(observations)} HTTP responses validated across {len(tested)} API operations")
