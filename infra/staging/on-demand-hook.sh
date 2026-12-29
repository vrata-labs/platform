#!/usr/bin/env bash
# Platform stand recipe for tools/vrata-stage.py: the tool creates and removes the server,
# this hook says what runs on it. Phases:
#   user-data  print cloud-config: administrator and CI keys of the user vrata
#   prepare    bootstrap-host.sh, then the repository admin token in the private env
#   deploy     first verified Staging Deploy of STAGE_DEPLOY_SHA on the new host (Wave 2 catalog), then the
#              gated activation of the reference catalog on the same SHA
# Inputs (files): STAGE_ADMIN_PUBKEY, STAGE_CI_PUBKEY, STAGE_ADMIN_TOKEN; secrets never enter user-data.
set -euo pipefail
phase=${1:?usage: on-demand-hook.sh user-data|prepare|deploy}
remote() { ssh -F "$STAGE_SSH_CONFIG" "$STAGE_SSH_ALIAS" "$@"; }

case $phase in
  user-data)
    admin_key=$(tr -d '\n' <"$STAGE_ADMIN_PUBKEY")
    ci_key=$(tr -d '\n' <"$STAGE_CI_PUBKEY")
    cat <<EOF
#cloud-config
hostname: ${STAGE_SERVER_NAME}
disable_root: true
ssh_pwauth: false
users:
  - name: vrata
    shell: /bin/bash
    sudo: "ALL=(ALL) NOPASSWD:ALL"
    lock_passwd: true
    ssh_authorized_keys:
      - ${admin_key}
      - ${ci_key}
EOF
    ;;
  prepare)
    remote 'cat > /tmp/vrata-ci.pub' <"$STAGE_CI_PUBKEY"
    remote "sudo bash -s -- --public-ip '$STAGE_PUBLIC_IP' --ssh-public-key /tmp/vrata-ci.pub" <infra/staging/bootstrap-host.sh
    # bootstrap generates a random admin token; CI calls the API with the STAGING_ADMIN_TOKEN secret.
    remote 'cat > /tmp/vrata-admin-token.py' <<'PY'
import os, re, sys
path, token = sys.argv[1], sys.stdin.read().strip()
if not re.fullmatch(r"[A-Za-z0-9_-]{32,}", token):
    raise SystemExit("admin_token_invalid")
lines = open(path).read().splitlines()
lines = [line for line in lines if not line.startswith("CONTROL_PLANE_ADMIN_TOKEN=")] + ["CONTROL_PLANE_ADMIN_TOKEN=" + token]
tmp = path + ".tmp"
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as stream:
    stream.write("\n".join(lines) + "\n")
os.replace(tmp, path)
print("admin_token_configured")
PY
    remote "sudo python3 /tmp/vrata-admin-token.py /opt/vrata/infra/docker/.env.staging && rm -f /tmp/vrata-admin-token.py /tmp/vrata-ci.pub" <"$STAGE_ADMIN_TOKEN"
    ;;
  deploy)
    # Dispatch runs on main even when the requested image comes from a historical SHA.
    # A failed lookup is not evidence that an input is unsupported.
    plugin_args=()
    if [[ ${STAGE_IDENTITY_V2:-true} == true ]]; then
      # Use the same retry policy as dispatch, including on an already installed stage tool.
      supported=$(python3 -B - "$VRATA_STAGE_BIN" "$STAGE_REPO" "$STAGE_DEPLOY_SHA" <<'PY'
import re, runpy, sys
tool, repo, target = sys.argv[1:]
github = runpy.run_path(tool)["GitHub"]()
for ref in ("main", target):
    workflow = github.gh("api", "-H", "Accept: application/vnd.github.raw+json",
                         f"repos/{repo}/contents/.github/workflows/staging-deploy.yml?ref={ref}")
    if not workflow.strip():
        raise SystemExit("stage_workflow_empty")
    if not re.search(r"^      activate_room_plugins_v2:\s*$", workflow, re.M):
        break
else:
    print("yes")
PY
)
      if [[ $supported == yes ]]; then plugin_args=(-f activate_room_plugins_v2=true); fi
    fi
    # A new host has no accepted release: bootstrap, and raise the identity floor and then the media codec boundary
    # before the first gate, so a fresh stand matches the activated shared staging. Both raises are irreversible.
    python3 -B "$VRATA_STAGE_BIN" dispatch --repo "$STAGE_REPO" --workflow staging-deploy.yml \
      -f "deploy_sha=$STAGE_DEPLOY_SHA" -f bootstrap=true -f "activate_identity_v2=${STAGE_IDENTITY_V2:-true}" \
      -f "activate_media_codec3=${STAGE_MEDIA_CODEC3:-true}" "${plugin_args[@]}"
    # Its first gate runs on the Wave 2 catalog and records the Wave 2 marker; the reference catalog that the full
    # staging suite expects is activated only by its own gated transition on the accepted image.
    python3 -B "$VRATA_STAGE_BIN" dispatch --repo "$STAGE_REPO" --workflow template-catalog.yml \
      -f operation=activate -f "expected_image_sha=$STAGE_DEPLOY_SHA"
    ;;
  *)
    echo "unknown phase: $phase" >&2
    exit 2
    ;;
esac
