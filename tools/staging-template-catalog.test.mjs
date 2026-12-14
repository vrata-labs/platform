import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("identity rollout reads the persistent floor while the API is down and rejects missing rows", () => {
  execFileSync("python3", ["-B", "-c", `
import importlib.util, tempfile
spec = importlib.util.spec_from_file_location("catalog", ${JSON.stringify(fileURLToPath(new URL("./staging-template-catalog.py", import.meta.url)))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
with tempfile.TemporaryDirectory() as root:
    host = m.CatalogHost(root)
    answers = iter(["f"]); host.run = lambda args: next(answers)
    assert host.minimum_identity_protocol() == 1
    answers = iter(["t", "2"])
    assert host.minimum_identity_protocol() == 2
    for values in (["t", ""], ["t", "0"], ["t", "1\\n2"], ["unexpected"]):
        answers = iter(values)
        try: host.minimum_identity_protocol()
        except ValueError as error: assert "invalid_protocol_floor" in str(error)
        else: raise AssertionError("missing/corrupt floor must fail closed")
    answers = iter(["t", "t"])
    assert host.identity_bound() is True
    answers = iter(["f"])
    assert host.identity_bound() is False
    import json
    def model(api, state): return json.dumps({"services":{"api":{"environment":{"STATE_TOKEN_SECRET":api}},"room-state":{"environment":{"STATE_TOKEN_SECRET":state}}}})
    signing = "configured-state-signing-secret-of-32-bytes"
    for a, b in ((None,None),("dev-state-secret","dev-state-secret"),(signing,"different-secret")):
        host.run = lambda args: model(a,b)
        try: host.validate_identity_configuration()
        except ValueError as error:
            assert "identity_rollout_state_secret" in str(error)
            assert "configured-secret" not in str(error) and "different-secret" not in str(error) and signing not in str(error)
        else: raise AssertionError("bad, short or drifting signing secret accepted")
    host.run = lambda args: model("configured-secret","configured-secret")
    try: host.validate_identity_configuration()
    except ValueError as error: assert str(error) == "identity_rollout_state_secret_too_short"
    else: raise AssertionError("a signing secret shorter than the v2 codec minimum was accepted")
    host.run = lambda args: model(signing, signing)
    from pathlib import Path
    env_file = Path(root)/"infra/docker/.env.staging"
    env_file.parent.mkdir(parents=True)
    env_file.write_text("VRATA_INTERNAL_SERVICE_TOKEN="+"x"*48+"\\n")
    host.validate_identity_configuration()
    def database(url): return json.dumps({"services":{"api":{"environment":{"POSTGRES_URL":url}},"postgres":{"environment":{"POSTGRES_USER":"vrata","POSTGRES_DB":"vrata"}}}})
    host.run = lambda args: database("postgres://vrata:test-only@postgres:5432/vrata")
    host.validate_identity_database()
    for url in ("postgres://vrata:test-only@external/vrata", "postgres://vrata:test-only@postgres/other", "postgres://vrata:test-only@postgres/vrata?options=custom"):
        host.run = lambda args: database(url)
        try: host.validate_identity_database()
        except ValueError as error: assert str(error) == "identity_rollout_requires_matching_bundled_database"
        else: raise AssertionError("probed an unrelated database")
`], { encoding: "utf8" });
});
