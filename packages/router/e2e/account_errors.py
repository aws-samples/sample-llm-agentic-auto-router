# /// script
# requires-python = ">=3.11"
# dependencies = ["boto3==1.43.126", "requests==2.34.2"]
# ///
"""Real error shapes per Bedrock route and Account (PR 4 deploy gate), for the router's failure classifier.

  uv run packages/router/e2e/account_errors.py --accounts home=<profile>,b=<profile>,c=<profile> \\
      --region us-east-1 --runtime-region us-west-2 [--model openai.gpt-6-astra] [--dry-run]
  # API key Accounts (ADR 0008): keys from environment variables, or short-term keys minted in-process
  uv run packages/router/e2e/account_errors.py --keys bkey=LLMAR_E2E_KEY --mint bshort=<profile>[:<seconds>] \\
      --key-case ok|inactive|expired [--wait-expiry] [--malformed] --region us-east-1 --runtime-region us-west-2

For each Account (an AWS CLI profile of that AWS account, the operator's own credentials, not the router's role) it
makes a few tiny calls straight to the Bedrock endpoints, signed with SigV4 by botocore, and records only what the
classifier reads: the HTTP status, the x-amzn-errortype header's type, and the body's error.type / error.code. Never a
message text, a request id or an account id.

Calls per Account (at most 7, each at most 16 output tokens; the error cases bill nothing):
  mantle   chat       ok            the model on bedrock-mantle <region> /openai/v1/chat/completions
  mantle   responses  ok            the same on /openai/v1/responses
  mantle   chat       bad-model     an id Mantle does not list (not-found shape)
  mantle   chat       bad-param     max_tokens on a GPT model (400 unsupported_parameter)
  mantle   chat       limited       --limited-model, if given (e.g. a model at its TPM limit: 429 rate_limit_error)
  runtime  messages   bad-model     bedrock-runtime <runtime-region> InvokeModel of an unknown id (ResourceNotFound or
                                    ValidationException shape, from the header)
  runtime  messages   denied        InvokeModel of a model the profile's account has no access to (--denied-model)

API key calls (--keys, --mint, --malformed; ADR 0008): bearer-token calls (`Authorization: Bearer <key>`, no SigV4)
to the same Mantle routes, per key: chat and responses, labelled with --key-case (ok, or the state the operator put the
key in: inactive after update-service-specific-credential --status Inactive, expired). --mint makes a short-term key
(a CallWithBearerToken presigned URL of the profile's session, at most 12 h) inside this process; --wait-expiry waits
until it has expired. --malformed sends one obviously fake key. Keys are never printed, logged or written: rows name
the key's code and its kind only.

Results: results/account-errors.json (gitignored), one row per call, plus the classifier's verdict computed with the
same rules as packages/router/src/selection.ts (classifyFailure), so a mismatch shows before the router meets it.
--dry-run prints the plan and makes no call. Approval: these are live calls; run them only at the deploy gate.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import pathlib
import re
import sys
import time
from typing import Any

import boto3
import requests
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest

# Mirror of selection.ts (keep in step; test: the router's selection.test.ts).
CAPACITY = {'ThrottlingException', 'ServiceQuotaExceededException', 'ServiceUnavailableException', 'ModelNotReadyException',
            'rate_limit_error', 'overloaded_error', 'rate_limit_exceeded', 'TooManyRequestsException'}
ACCESS = {'AccessDeniedException', 'ResourceNotFoundException', 'UnrecognizedClientException', 'permission_error', 'not_found_error'}
# API key Accounts only (selection.ts KEY_DENIED_TYPES and the bare 401).
KEY_ACCESS = {'authentication_error', 'invalid_api_key', 'permission_denied_error'}
CODE = re.compile(r'^[A-Za-z][A-Za-z0-9_.:-]{0,59}$')
PROMPT = 'Reply with one word: ok'


def classify(status: int, header: str | None, body_code: str | None, api_key: bool = False) -> str | None:
    for t in (header, body_code):
        if t in CAPACITY:
            return 'capacity'
        if t in ACCESS or (api_key and t in KEY_ACCESS):
            return 'access'
    if status in (429, 529):
        return 'capacity'
    if api_key and status == 401:
        return 'access'
    if status == 403:
        return 'access'
    return None


def code(v: Any) -> str | None:
    return v if isinstance(v, str) and CODE.match(v) else None


def shape(r: requests.Response, api_key: bool = False) -> dict[str, Any]:
    header = r.headers.get('x-amzn-errortype')
    htype = code(header.split(':', 1)[0].split('#')[-1].strip()) if header else None
    try:
        j = r.json()
    except ValueError:
        j = {}
    err = j.get('error') if isinstance(j, dict) and isinstance(j.get('error'), dict) else {}
    body = code(err.get('code')) or code(err.get('type'))
    out: dict[str, Any] = {'status': r.status_code, 'errortype': htype, 'errorType': code(err.get('type')), 'errorCode': code(err.get('code'))}
    if r.status_code >= 400:
        out['kind'] = classify(r.status_code, htype, body, api_key)
    else:
        u = j.get('usage') if isinstance(j, dict) else None
        out['usage'] = {k: u.get(k) for k in ('prompt_tokens', 'completion_tokens', 'input_tokens', 'output_tokens') if isinstance(u, dict) and k in u}
    return out


def signed_post(session: boto3.Session, service: str, region: str, url: str, body: dict[str, Any]) -> requests.Response:
    req = AWSRequest('POST', url, data=json.dumps(body), headers={'content-type': 'application/json'})
    SigV4Auth(session.get_credentials().get_frozen_credentials(), service, region).add_auth(req)
    return requests.post(url, data=req.body, headers=dict(req.headers), timeout=60)


def mint_short_term(session: boto3.Session, region: str, seconds: int) -> str:
    """A short-term Bedrock API key (as the AWS token generator makes it): base64 of a presigned CallWithBearerToken URL."""
    from botocore.auth import SigV4QueryAuth
    # As aws-bedrock-token-generator makes it: a presigned POST (the method is part of the signature).
    req = AWSRequest('POST', 'https://bedrock.amazonaws.com/', params={'Action': 'CallWithBearerToken'}, headers={'host': 'bedrock.amazonaws.com'})
    SigV4QueryAuth(session.get_credentials().get_frozen_credentials(), 'bedrock', region, expires=seconds).add_auth(req)
    url = req.url.replace('https://', '', 1) + '&Version=1'
    return 'bedrock-api-key-' + base64.b64encode(url.encode()).decode()


def bearer_post(key: str, url: str, body: dict[str, Any]) -> requests.Response:
    return requests.post(url, json=body, headers={'authorization': f'Bearer {key}'}, timeout=60)


def key_plan(a: argparse.Namespace) -> list[tuple[str, str, str, dict[str, Any]]]:
    m = f'https://bedrock-mantle.{a.region}.api.aws/openai/v1'
    return [
        ('chat', a.key_case, f'{m}/chat/completions', {'model': a.model, 'messages': [{'role': 'user', 'content': PROMPT}], 'max_completion_tokens': 16}),
        ('responses', a.key_case, f'{m}/responses', {'model': a.model, 'input': PROMPT, 'max_output_tokens': 16, 'store': False}),
    ]


def plan(a: argparse.Namespace) -> list[tuple[str, str, str, str, dict[str, Any]]]:
    m = f'https://bedrock-mantle.{a.region}.api.aws/openai/v1'
    rt = f'https://bedrock-runtime.{a.runtime_region}.amazonaws.com'
    chat = lambda model, **x: {'model': model, 'messages': [{'role': 'user', 'content': PROMPT}], **x}
    msgs = {'anthropic_version': 'bedrock-2023-05-31', 'max_tokens': 16, 'messages': [{'role': 'user', 'content': PROMPT}]}
    calls = [
        ('mantle', 'chat', 'ok', f'{m}/chat/completions', chat(a.model, max_completion_tokens=16)),
        ('mantle', 'responses', 'ok', f'{m}/responses', {'model': a.model, 'input': PROMPT, 'max_output_tokens': 16, 'store': False}),
        ('mantle', 'chat', 'bad-model', f'{m}/chat/completions', chat('openai.no-such-model-0', max_completion_tokens=16)),
        ('mantle', 'chat', 'bad-param', f'{m}/chat/completions', chat(a.model, max_tokens=16)),
        ('runtime', 'messages', 'bad-model', f'{rt}/model/anthropic.no-such-model-0/invoke', msgs),
    ]
    if a.limited_model:
        calls.append(('mantle', 'chat', 'limited', f'{m}/chat/completions', chat(a.limited_model, max_completion_tokens=16)))
    if a.denied_model:
        calls.append(('runtime', 'messages', 'denied', f'{rt}/model/{a.denied_model}/invoke', msgs))
    return calls


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    p.add_argument('--accounts', default='', help='code=profile,... (the Account codes as in the console)')
    p.add_argument('--keys', default='', help='code=ENV_VAR,...: API key Accounts\' keys, read from these environment variables')
    p.add_argument('--mint', default='', help='code=profile[:seconds],...: short-term keys minted from these profiles (default 900 s)')
    p.add_argument('--key-case', default='ok', help='the label of the key calls (ok, inactive, expired)')
    p.add_argument('--wait-expiry', action='store_true', help='with --mint: wait until the minted keys have expired')
    p.add_argument('--wait-extra', type=int, default=5, help='with --wait-expiry: seconds to wait past the expiry (default 5)')
    p.add_argument('--malformed', action='store_true', help='one call with an obviously fake key')
    p.add_argument('--region', required=True, help='the Accounts\' Mantle Region')
    p.add_argument('--runtime-region', required=True, help='a bedrock-runtime Region for the runtime cases')
    p.add_argument('--model', default='openai.gpt-6-astra')
    p.add_argument('--limited-model')
    p.add_argument('--denied-model')
    p.add_argument('--dry-run', action='store_true')
    a = p.parse_args()
    accounts = dict(x.split('=', 1) for x in a.accounts.split(',') if x)
    keys = dict(x.split('=', 1) for x in a.keys.split(',') if x)
    mints = dict(x.split('=', 1) for x in a.mint.split(',') if x)
    calls = plan(a)
    if a.dry_run:
        for c in accounts:
            for svc, route, case, url, _ in calls:
                print(c, svc, route, case, re.sub(r'\d{12}', '<acct>', url))
        for c in [*keys, *mints, *(['malformed'] if a.malformed else [])]:
            for route, case, url, _ in key_plan(a)[: 1 if c == 'malformed' else 2]:
                print(c, 'mantle-bearer', route, 'malformed' if c == 'malformed' else case, url)
        return
    rows = []
    # API key calls first (a minted key may be waited out).
    bearer: list[tuple[str, str, str]] = []  # (code, kind, key) -- the key never leaves this list
    for c, env in keys.items():
        k = os.environ.get(env, '')
        if not k:
            sys.exit(f'--keys {c}: environment variable {env} is empty')
        bearer.append((c, 'long-term' if k.startswith('ABSK') else 'short-term', k))
    longest = 0
    for c, spec in mints.items():
        profile, _, secs = spec.partition(':')
        seconds = int(secs or 900)
        longest = max(longest, seconds)
        bearer.append((c, 'short-term', mint_short_term(boto3.Session(profile_name=profile), a.region, seconds)))
    if a.wait_expiry and mints:
        time.sleep(longest + a.wait_extra)
    if a.malformed:
        bearer.append(('malformed', 'long-term', 'ABSK' + base64.b64encode(b'not-a-real-key-at-000000000000:fake').decode()))
    for c, kind, k in bearer:
        for route, case, url, body in key_plan(a)[: 1 if c == 'malformed' else 2]:
            try:
                row = shape(bearer_post(k, url, body), api_key=True)
            except requests.RequestException as e:
                row = {'status': None, 'network': type(e).__name__}
            rows.append({'account': c, 'service': 'mantle-bearer', 'keyKind': kind, 'route': route, 'case': 'malformed' if c == 'malformed' else case, **row})
            print(json.dumps(rows[-1]))
    for c, profile in accounts.items():
        s = boto3.Session(profile_name=profile)
        for svc, route, case, url, body in calls:
            signing = 'bedrock-mantle' if svc == 'mantle' else 'bedrock'
            region = a.region if svc == 'mantle' else a.runtime_region
            try:
                row = shape(signed_post(s, signing, region, url, body))
            except requests.RequestException as e:
                row = {'status': None, 'network': type(e).__name__}
            rows.append({'account': c, 'service': svc, 'route': route, 'case': case, **row})
            print(json.dumps(rows[-1]))
    out = pathlib.Path(__file__).parent / 'results' / 'account-errors.json'
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps({'region': a.region, 'runtimeRegion': a.runtime_region, 'rows': rows}, indent=1) + '\n')
    bad = [r for r in rows if r['case'] == 'limited' and r.get('kind') != 'capacity']
    # A key that should work and does not, or a refused key the classifier would not treat as an access failure.
    bad += [r for r in rows if r['service'] == 'mantle-bearer' and ((r['case'] == 'ok' and r.get('status') != 200) or (r['case'] != 'ok' and r.get('kind') != 'access'))]
    sys.exit(1 if bad else 0)


if __name__ == '__main__':
    main()
