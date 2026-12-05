import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { readSource } from "../helpers/source.js";

const TIMEOUT = 20_000;
const GUARD_FAILURE = 99;
const bash = ["C:/Program Files/Git/bin/bash.exe", "bash", "/usr/bin/bash"]
    .find((candidate) => spawnSync(candidate, ["-c", "exit 0"], {timeout: TIMEOUT}).status === 0);
const posix = (value) => value.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);

const install = (t, engine, compose = true) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "myspeed-docker-install-")));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    // Network tools and a downloaded shell are forbidden in the fixture.
    for (const name of ["curl", "wget", "sh"]) {
        fs.writeFileSync(path.join(bin, name),
            '#!/bin/sh\nprintf \'%s\\n\' "${0##*/}" >> "$SANDBOX/unexpected"\nexit 99\n', {mode: 0o755});
    }
    fs.writeFileSync(path.join(bin, "docker"), `#!/bin/sh
echo "$*" >> "$SANDBOX/calls"
[ "$*" = "compose version" ] && [ "$COMPOSE" = false ] && exit 1
exit 0
`, {mode: 0o755});
    const prefix = `export PATH="$SANDBOX/bin:$PATH"
command() {
    if [ "$*" = "-v docker" ] && [ "$ENGINE" = false ]; then return 1; fi
    builtin command "$@"
}
[ "$(command -v curl)" = "$SANDBOX/bin/curl" ] || exit ${GUARD_FAILURE}
`;
    const script = path.join(root, "install.sh");
    fs.writeFileSync(script, prefix + readSource("scripts/docker-install.sh")
        .replace("if [ $EUID -ne 0 ]; then", "if false; then")
        .replaceAll("/opt/myspeed-dockerized", `${posix(root)}/installation`));
    const result = spawnSync(bash, [script], {encoding: "utf8", timeout: TIMEOUT,
        env: {...process.env, SANDBOX: posix(root), ENGINE: String(engine), COMPOSE: String(compose)}});
    assert.ifError(result.error);
    return {status: result.status, output: result.stdout + result.stderr,
        calls: fs.existsSync(path.join(root, "calls")) ? fs.readFileSync(path.join(root, "calls"), "utf8") : "",
        unexpected: fs.existsSync(path.join(root, "unexpected")) ? fs.readFileSync(path.join(root, "unexpected"), "utf8") : ""};
};

it("refuses a missing engine without downloading or running an installer", {skip: !bash}, (t) => {
    const result = install(t, false);
    assert.equal(result.status, 1);
    assert.match(result.output, /Docker Engine is not installed/);
    assert.equal(result.calls, "");
    assert.equal(result.unexpected, "");
});

it("uses a preinstalled engine and Compose", {skip: !bash}, (t) => {
    const result = install(t, true);
    assert.equal(result.status, 0, result.output);
    assert.match(result.calls, /compose version[\s\S]*compose pull[\s\S]*compose up -d/);
    assert.equal(result.unexpected, "");
});

it("identifies a missing Compose plugin without pulling the image", {skip: !bash}, (t) => {
    const result = install(t, true, false);
    assert.equal(result.status, 1);
    assert.match(result.output, /Compose plugin is not/);
    assert.doesNotMatch(result.calls, /compose pull/);
});
