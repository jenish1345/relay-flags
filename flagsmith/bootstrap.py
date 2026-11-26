"""
Relay Flags: one-shot Flagsmith bootstrap.

Runs inside the official Flagsmith image via:
    flagsmith shell --command "exec(open('/relay/bootstrap.py').read())"

It is idempotent: on every `docker compose up` it makes sure that
  - an admin user exists (so you can log in to the dashboard for the demo),
  - an organisation, project and environment exist,
  - an organisation-level Admin API key (MasterAPIKey) exists,
and writes the IDs/keys the Relay backend needs to /bootstrap/flagsmith.json
(a docker volume shared read-only with the backend).

Why the Django shell instead of the REST API: a brand-new Flagsmith has no API
key yet, so something has to mint the first one. Everything after this
(flags, metrics, experiments, warehouse) goes through the REST Admin API.
"""

import json
import os

from api_keys.models import MasterAPIKey
from environments.models import Environment
from organisations.models import Organisation, OrganisationRole
from projects.models import Project
from users.models import FFAdminUser

OUT_PATH = os.environ.get("RELAY_BOOTSTRAP_OUT", "/bootstrap/flagsmith.json")
ADMIN_EMAIL = os.environ.get("RELAY_FS_ADMIN_EMAIL", "admin@relay.local").lower()
ADMIN_PASSWORD = os.environ.get("RELAY_FS_ADMIN_PASSWORD", "")
ORG_NAME = os.environ.get("RELAY_FS_ORG", "Relay Flags")
PROJECT_NAME = os.environ.get("RELAY_FS_PROJECT", "relay-flags-demo")
ENV_NAME = os.environ.get("RELAY_FS_ENVIRONMENT", "Production")
KEY_NAME = "relay-flags-backend"


def log(msg: str) -> None:
    print(f"[relay-bootstrap] {msg}", flush=True)


# 1. Admin user (dashboard login for the demo).
user = FFAdminUser.objects.filter(email__iexact=ADMIN_EMAIL).first()
if user is None:
    user = FFAdminUser.objects.create_superuser(email=ADMIN_EMAIL, password=None, is_active=True)
    log(f"created admin user {ADMIN_EMAIL}")
if ADMIN_PASSWORD and not user.check_password(ADMIN_PASSWORD):
    user.set_password(ADMIN_PASSWORD)
    user.save()
    log("admin password set from RELAY_FS_ADMIN_PASSWORD")

# 2. Organisation / project / environment.
org, created = Organisation.objects.get_or_create(name=ORG_NAME)
if created:
    log(f"created organisation {ORG_NAME}")
if not user.organisations.filter(id=org.id).exists():
    user.add_organisation(org, OrganisationRole.ADMIN)

project, created = Project.objects.get_or_create(name=PROJECT_NAME, organisation=org)
if created:
    log(f"created project {PROJECT_NAME}")

environment, created = Environment.objects.get_or_create(name=ENV_NAME, project=project)
if created:
    log(f"created environment {ENV_NAME}")

# 3. Admin API key. Flagsmith only stores a hash, so the plaintext key is only
#    available at creation time. Reuse the one in the output file if it's still valid.
previous = {}
if os.path.exists(OUT_PATH):
    with open(OUT_PATH) as f:
        previous = json.load(f)

api_key = previous.get("adminApiKey")
if not api_key or not MasterAPIKey.objects.is_valid(api_key):
    _, api_key = MasterAPIKey.objects.create_key(name=KEY_NAME, organisation=org, is_admin=True)
    log("created new organisation Admin API key")
else:
    log("reusing existing Admin API key")

out = {
    "organisationId": org.id,
    "projectId": project.id,
    "environmentId": environment.id,
    # Client-side environment key: used by the sample app's SDK and in
    # /api/v1/environments/{key}/... Admin API paths.
    "environmentKey": environment.api_key,
    "adminApiKey": api_key,
}
os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
with open(OUT_PATH, "w") as f:
    json.dump(out, f, indent=2)
log(f"wrote {OUT_PATH} (project={project.id}, environment={environment.api_key})")
