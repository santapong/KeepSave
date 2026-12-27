"""Cross-runtime workload exercise. Only synthetic data and credential-free results."""
import importlib.util
import os
from pathlib import Path
import secrets
import uuid
from datetime import datetime, timedelta, timezone

from robot.api.deco import keyword, library

from AuthParity import AuthParity, PROJECTS, bearer, request

# Always exercise the SDK that belongs to this checkout.
ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("workload_sdk", ROOT / "sdks/python/keepsave/client.py")
sdk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sdk)


def private_file(path, material):
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as stream:
        stream.write(material)
    return str(path)


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def expect_error(code, operation):
    try:
        operation()
    except sdk.KeepSaveError as error:
        check(error.code == code, "Unexpected SDK refusal code")
    else:
        raise AssertionError("Unexpected SDK success")


@library(scope="SUITE")
class WorkloadSafety(AuthParity):
    def _seed(self):
        self.credentials = {"email": "owner@example.invalid", "password": "Ks!" + secrets.token_hex(20) + "4"}
        login = self._go("POST", "/api/v1/auth/register", 201, payload=self.credentials)
        self.owner = bearer(login["token"])

    @keyword
    def start_workload_stack(self):
        self.fixture.max_connections = 18
        self.start_parity_stack()
        self.enable_workload_stack()

    def enable_workload_stack(self):
        f = self.fixture
        f.stop_public_api()
        for role in ("health_reader", "health_writer"):
            f._sql(f"CREATE ROLE {role} LOGIN; GRANT CONNECT ON DATABASE postgres TO {role};")
        for name, variable, role in [
            ("project-metadata", "reader", "parity_reader"),
            ("secret-read", "vault", "health_reader"),
            ("historical-read", "vault", "health_reader"),
            ("secret-write", "writer", "health_writer"),
        ]:
            grants = ROOT / "backend-rust/sql" / (name + "-grants.sql")
            f._sql(f"\\set {variable} {role}\n" + grants.read_text())
        env = {
            "KEEPSAVE_RUST_RESPONSE_TIMEZONE": self.zone,
            "KEEPSAVE_RUST_MASTER_KEY_FILE": private_file(f.root / "fixture.master", self.master),
            "KEEPSAVE_RUST_SECRET_DATABASE_URL": f._database_url("health_reader"),
            "KEEPSAVE_RUST_SECRET_WRITER_DATABASE_URL": f._database_url("health_writer"),
        }
        for flag in ("AUTH_READS", "PROJECT_METADATA", "SECRET_READS", "BATCH_READS",
                     "HISTORICAL_READS", "SECRET_WRITES"):
            env["KEEPSAVE_RUST_" + flag] = "1"
        f._start_rust_api("parity_reader", env)
        f._json("/readyz", 200)
        self.rust = f.port

    def api(self, port, method, path, expected=200, body=None, headers=None):
        status, data = request(port, method, path, self.owner if headers is None else headers, body)
        check(status == expected, f"{method} expected {expected} and returned {status}")
        return data

    @keyword
    def create_workload_project(self):
        self.new_project("Importer " + secrets.token_hex(4))
        self.values = {key: secrets.token_hex(20) for key in ("IMPORT_TOKEN", "IMPORT_URL", "ALERT_WEBHOOK")}
        self.ids = {}
        for key, value in self.values.items():
            body = {"key": key, "value": value, "environment": "alpha"}
            row = self.api(self.rust, "POST", self.base + "/secrets", 201, body)["secret"]
            self.ids[key] = row["id"]
        self.item = self.base + "/secrets/" + self.ids["IMPORT_TOKEN"]
        self.grant = {"project_id": self.project, "environment": "alpha", "scopes": ["read:IMPORT_*"]}

    def new_project(self, name):
        proj = self.api(self.go_port, "POST", PROJECTS, 201, {"name": name})["project"]
        self.project = str(uuid.UUID(proj["id"]))
        self.base = PROJECTS + "/" + self.project

    def issue(self):
        expiry = datetime.now(timezone.utc) + timedelta(hours=24)
        data = self.api(self.go_port, "POST", "/api/v1/api-keys", 201,
                        dict(self.grant, name="importer", expires_at=expiry.isoformat()))
        self.issued = data["api_key"]
        self.workload = {"X-API-Key": data["raw_key"]}
        return sdk.KeepSaveClient(f"http://127.0.0.1:{self.go_port}", api_key=data["raw_key"], timeout=5)

    def inspect(self):
        return self.api(self.go_port, "GET", self.base + "/key-safety")

    def counts(self):
        return self.fixture._sql(f"""SELECT
            (SELECT count(*) FROM audit_log WHERE project_id='{self.project}'),
            (SELECT count(*) FROM outbox_jobs WHERE payload->>'project_id'='{self.project}'),
            (SELECT count(*) FROM vault_revisions WHERE project_id='{self.project}'),
            (SELECT COALESCE(sum(sealed_revisions),0) FROM vault_key_usage u
             JOIN vault_keys k ON k.id=u.key_id WHERE k.project_id='{self.project}');""").stdout.strip()

    @keyword
    def compare_reviewed_and_issued_access(self):
        before = self.counts()
        preview = self.api(self.go_port, "POST", "/api/v1/api-keys/preview", 200, self.grant)
        names = ["IMPORT_TOKEN", "IMPORT_URL"]
        check(preview == {"truncated": False, "matches": [
            {"key": name, "environment": "alpha"} for name in names]}, "Incorrect names-only preview")
        check(before == self.counts(), "Preview changed audit, outbox or vault")
        self.issue()
        # An environment/name-restricted grant has no valid target on
        # account-wide routes. A secret preview must not imply account access.
        for path in ("/api/v1/applications", "/api/v1/agent/activity"):
            self.api(self.go_port, "GET", path, 403, headers=self.workload)
        for port in (self.go_port, self.rust):
            batch = self.api(port, "POST", self.base + "/secrets/batch", 200,
                             {"environment": "alpha", "keys": list(self.values)}, self.workload)
            check([row["key"] for row in batch["secrets"]] == names, "Grant broader than reviewed")
            check(batch["missing_keys"] == ["ALERT_WEBHOOK"], "Unexpected hidden name")
            check(all(row["value"] == self.values[row["key"]] for row in batch["secrets"]), "Value mismatch")
            self.api(port, "GET", self.base + "/secrets?environment=uat", 403, headers=self.workload)
            self.api(port, "PUT", self.item, 403, {"value": secrets.token_hex(12)}, self.workload)

    @keyword
    def compare_conditional_writes(self):
        client = sdk.KeepSaveClient(f"http://127.0.0.1:{self.rust}", token=self.owner["Authorization"][7:], timeout=5)
        changed = secrets.token_hex(20)
        self.api(self.go_port, "PUT", self.item, 200, {"value": changed, "expected_revision": 1})
        before = self.counts()
        def save(revision):
            return client.update_secret(self.project, self.ids["IMPORT_TOKEN"], self.values["IMPORT_TOKEN"],
                                        expected_revision=revision)
        expect_error(409, lambda: save(1))
        check(self.counts() == before, "Stale write left a receipt, revision or usage change")
        check(save(2)["revision"] == 3, "Expected guarded update")
        for port in (self.go_port, self.rust):
            row = self.api(port, "GET", self.item)["secret"]
            check(row["revision"] == 3 and row["value"] == self.values["IMPORT_TOKEN"], "Update mismatch")

    @keyword
    def verify_health_and_offboarding(self):
        client = self.issue()
        client.report_workload_health(self.project, "provider_rejected")
        reports = self.inspect()["reports"]
        check(len(reports) == 1 and reports[0]["key_id"] == self.issued["id"] and
              reports[0]["status"] == "provider_rejected", "Provider failure not recorded")
        before = self.counts()
        expect_error(429, lambda: client.report_workload_health(self.project, "success"))
        self.api(self.go_port, "POST", self.base + "/workload-health", 400,
                 {"status": "success", "url": "https://example.invalid"}, self.workload)
        check(before == self.counts(), "Rejected report created receipts")
        check(len(client.list_secrets(self.project, "alpha")) == 2, "Cache warm-up failed")
        self.api(self.go_port, "DELETE", "/api/v1/api-keys/" + self.issued["id"], 204)
        client.clear_cache()
        expect_error(401, lambda: client.list_secrets(self.project, "alpha"))
        expect_error(401, lambda: client.report_workload_health(self.project, "success"))
        self.api(self.rust, "GET", self.item, 401, headers=self.workload)
        check(self.inspect()["reports"] == [], "Live report survived key deletion")

    @keyword
    def verify_key_usage_and_rotation(self):
        def usage(n):
            check(self.inspect()["encryption"] == {
                "sealed_revisions": n, "rotation_recommended": False, "warning_at": 2**28,
            }, "Wrong active data key counter")
        usage(3)
        self.api(self.go_port, "PUT", self.item, 200, {"value": secrets.token_hex(24), "expected_revision": 1})
        usage(4)
        self.api(self.go_port, "POST", self.item + "/versions/1/restore", 200, {"expected_current_revision": 2})
        usage(5)
        self.api(self.go_port, "POST", self.base + "/rotate-keys")
        usage(3)
        for port in (self.rust, self.go_port):
            historic = self.api(port, "GET", self.item + "/versions/1")
            current = self.api(port, "GET", self.item)["secret"]
            check(current["revision"] == 4 and historic["value"] == current["value"] ==
                  self.values["IMPORT_TOKEN"], "Rotation changed readable history")
        self._stop_go()
        self._start_go()
        usage(3)

    @keyword
    def refuse_a_stale_delete(self):
        value = secrets.token_hex(12)
        self.api(self.rust, "PUT", self.item, 200, {"value": value, "expected_revision": 1})
        before = self.counts()
        self.api(self.go_port, "DELETE", self.item + "?expected_revision=1", 409)
        check(self.counts() == before, "A stale delete changed the journal, audit, jobs or key count")
        for port in (self.go_port, self.rust):
            row = self.api(port, "GET", self.item)["secret"]
            check(row["revision"] == 2 and row["value"] == value, "A newer value was lost")
        self.api(self.go_port, "DELETE", self.item + "?expected_revision=2", 204)
        self.api(self.rust, "GET", self.item, 404)

    @keyword
    def verify_application_directory(self):
        self.issue()
        directory = "/api/v1/applications"
        guest = self._go("POST", "/api/v1/auth/register", 201, payload={
            "email": "guest@example.invalid", "password": "Gs!" + secrets.token_hex(20) + "4",
        })
        other = bearer(guest["token"])
        item = {"name": "Fixture", "url": "https://example.invalid/notices", "icon": "IN"}
        saved = self.api(self.go_port, "POST", directory, 201, item)["application"]
        path = directory + "/" + saved["id"]
        self.api(self.go_port, "GET", path, 404, headers=other)
        self.api(self.go_port, "POST", path + "/favorite", 404, headers=other)
        self.api(self.go_port, "GET", path, 403, headers=self.workload)
        self.api(self.go_port, "POST", path + "/favorite", 200)
        item["name"] = "Edited"
        changed = self.api(self.go_port, "PUT", path, 200, item)["application"]
        check(changed["name"] == "Edited" and changed["is_favorite"], "Update lost favorite")
        self._stop_go()
        self._start_go()
        detail = self.api(self.go_port, "GET", path)["application"]
        check(detail["is_favorite"] and detail["name"] == "Edited", "Directory state lost after restart")
        self.api(self.go_port, "DELETE", path, 204)
        self.api(self.go_port, "GET", path, 404)
