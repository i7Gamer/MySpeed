import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readSource, withoutComments } from "../helpers/source.js";

const TIMEOUT_MS = 5000;
const DOCS = ["README.md", "README.de.md"];
const installer = readSource("scripts/install.sh");
const shell = ["C:/Program Files/Git/bin/bash.exe", "bash", "/usr/bin/bash"]
    .find(candidate => spawnSync(candidate, ["-c", "exit 0"], {timeout: TIMEOUT_MS}).status === 0);
const run = (code, cwd, env = {}) => {
    const result = spawnSync(shell, ["-c", code], {cwd, encoding: "utf8", timeout: TIMEOUT_MS,
        env: {...process.env, BASH_ENV: "", ...env}});
    assert.ifError(result.error);
    return {...result, output: result.stdout + result.stderr};
};

const GUARD = /^[ \t]*printf '%s {2}install\.sh\\n' "\$\{INSTALLER_SHA256,,\}" \| sha256sum --check --strict - &&\n[ \t]+sudo bash \.\/install\.sh --binary-sha256 "\$BINARY_SHA256"[ \t]*$/m;
const bashBlocks = docs => [...docs.matchAll(/```bash\n([\s\S]*?)\n```/g)].map(m => m[1]);
const RELEASE_INSTALLER_URL = "https://github.com/i7Gamer/MySpeed/releases/latest/download/install.sh";
const defaultExamples = docs => {
    const blocks = bashBlocks(docs);
    const download = blocks.findIndex(block => block.includes(RELEASE_INSTALLER_URL));
    const install = blocks.findIndex(block => block === "sudo bash ./install.sh");
    assert.ok(download >= 0 && install > download, "download the latest release script before the default sudo command");
    // Only this fixed, local-file command sequence may run in the fixture below.
    assert.equal(blocks[download], [
        'installer_dir=$(mktemp -d) &&',
        '  cd "$installer_dir" &&',
        '  curl -fsSL -o install.sh.download ' + RELEASE_INSTALLER_URL + ' &&',
        '  mv install.sh.download install.sh'
    ].join("\n"), "stage the download in a private directory; never pipe it to a shell");
    return {download: blocks[download], install: blocks[install]};
};

const guardedExample = docs => {
    const example = bashBlocks(docs).map(block => block.match(GUARD)?.[0]).find(Boolean);
    assert.ok(example, "the actual script checksum verifier must guard sudo, not just print a checksum");
    return example;
};
const temp = t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myspeed-bootstrap-trust-"));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    return dir;
};
const fixture = (dir, name) => {
    const bytes = Buffer.from("inert bootstrap verification fixture\n");
    fs.writeFileSync(path.join(dir, name), bytes);
    return createHash("sha256").update(bytes).digest("hex");
};
const helper = name => {
    const pattern = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}`, "m");
    const match = installer.match(pattern);
    assert.ok(match, `missing helper: ${name}`);
    return match[0];
};
const fakeHashTools = [
    'command() { [ "$1" = -v ] && [ "$2" = "$HASH_FIXTURE_TOOL" ]; }',
    'sha256sum() { printf "%s  -\\n" "$HASH_FIXTURE_DIGEST"; return "$HASH_FIXTURE_EXIT"; }',
    'shasum() { sha256sum "$@"; }',
    'openssl() { printf "SHA2-256(stdin)= %s\\n" "$HASH_FIXTURE_DIGEST"; return "$HASH_FIXTURE_EXIT"; }'
].join("\n");

describe("independent bootstrap trust", () => {
    for (const file of DOCS) {
        it(`${file} checks the local script before elevation and pins the binary`, () => {
            const docs = readSource(file);
            assert.doesNotMatch(docs, /sudo bash \/tmp\/myspeed-install\.sh/);
            guardedExample(docs);
        });
    }

    for (const file of DOCS) {
        it(`${file} offers a usable default command without digest pins`, () => {
            defaultExamples(readSource(file));
        });
    }

    it("runs only the downloaded local file after a successful default download", {skip: !shell && "Bash required"}, t => {
        const root = temp(t);
        const output = path.join(root, "download dir", "install.sh");
        fs.mkdirSync(path.dirname(output));
        const {download, install} = defaultExamples(readSource(DOCS[0]));
        // Never invoke the real curl, sudo or installed bytes; a failed curl
        // simulates the partial file left by an interrupted download.
        const stubs = [
            'mktemp() { [ "$*" = "-d" ] || return 1; printf "%s\\n" "download dir"; }',
            'curl() { [ "$#" -eq 4 ] && [ "$1:$2:$3:$4" = "-fsSL:-o:install.sh.download:$INSTALLER_URL" ] || return 1;',
            '    printf "%s\\n" "inert download" > "$3"; return "$DOWNLOAD_STATUS"; }',
            'sudo() { [ "$*" = "bash ./install.sh" ] && [ -s ./install.sh ] || return 1; printf "%s\\n" "WOULD_ELEVATE"; }'
        ].join("\n");
        const invoke = status => run([stubs, "{", download, "} && {", install, "}"].join("\n"),
            root, {INSTALLER_URL: RELEASE_INSTALLER_URL, DOWNLOAD_STATUS: status});
        const success = invoke("0");
        assert.equal(success.status, 0, success.output);
        assert.match(success.stdout, /^WOULD_ELEVATE$/m);
        assert.equal(fs.readFileSync(output, "utf8"), "inert download\n");
        fs.unlinkSync(output);

        const failure = invoke("22");
        assert.notEqual(failure.status, 0, failure.output);
        assert.doesNotMatch(failure.stdout, /WOULD_ELEVATE/);
        assert.equal(fs.existsSync(output), false, "a partial transfer must not become install.sh");
    });

    it("finds the same guarded command in LF and CRLF copies of each README", t => {
        const dir = temp(t);
        for (const file of DOCS) {
            const docs = readSource(file);
            const expected = guardedExample(docs);
            for (const ending of ["\n", "\r\n"]) {
                const copy = path.join(dir, file);
                fs.writeFileSync(copy, docs.replaceAll("\n", ending));
                assert.equal(guardedExample(readSource(copy)), expected);
            }
            assert.throws(() => guardedExample(docs.replace("sha256sum --check --strict -", "cat")),
                /actual script checksum verifier/);
        }
    });

    const hasStrictSha = shell && run("sha256sum --help").stdout.includes("--strict");
    it("the documented verification command accepts only the inert script bytes with the trusted digest",
        {skip: !hasStrictSha && "GNU sha256sum or compatible tool required"}, t => {
            const dir = temp(t);
            const digest = fixture(dir, "install.sh");
            // Run only the matched verifier, never the second line that elevates the installer.
            const verify = guardedExample(readSource(DOCS[0])).split("\n")[0] + '\nprintf "VERIFIED\\n"';
            const correct = run(verify, dir, {INSTALLER_SHA256: digest.toUpperCase()});
            assert.equal(correct.status, 0, correct.output);
            assert.match(correct.stdout, /VERIFIED/);
            const wrong = run(verify, dir, {INSTALLER_SHA256: "0".repeat(64)});
            assert.notEqual(wrong.status, 0, wrong.output);
            assert.doesNotMatch(wrong.stdout, /VERIFIED/);
        });

    it("does not execute a download or request root simply to choose a method", () => {
        const menu = withoutComments(readSource("scripts/chooser.sh"));
        assert.doesNotMatch(menu, /(?:^|[\s;(])(?:curl|wget|sudo|exec|bash|sh)(?:[ \t;]|$)|\bEUID\b/m);
        assert.match(menu, /Docker/);
        assert.match(menu, /install\.sh/);
        assert.match(menu, /optionally verify independently supplied digests/);
    });

    const pinCheckBlock = () => {
        // Keep the literal Bash: the shared comment stripper also drops case's wildcard arm.
        const from = installer.indexOf('\nif [ -n "$BINARY_SHA256" ]', installer.indexOf("\nmatches_binary_pin()"));
        const to = installer.indexOf('\nCHECKSUM_URL=$(release_asset_url "SHA256SUMS")', from);
        assert.ok(from > 0 && to > from);
        return installer.slice(from, to);
    };

    it("checks a supplied pin before release checksum opt-outs or installation", () => {
        const code = withoutComments(installer);
        const check = code.indexOf('matches_binary_pin "$DOWNLOAD_TMP" "$BINARY_SHA256"');
        assert.ok(check > 0);
        const branch = pinCheckBlock();
        assert.match(branch, /rm -f "\$DOWNLOAD_TMP"/);
        assert.match(branch, /exit 1/);
        assert.ok(code.indexOf('CHECKSUM_URL=$(release_asset_url "SHA256SUMS")') > check);
        assert.ok(code.indexOf('if ! chmod 755 "$DOWNLOAD_TMP"') > check);
        assert.ok(code.indexOf('mv -f "$DOWNLOAD_TMP" myspeed') > check);
    });

    const noShell = !shell && "Bash required for isolated helper";
    for (const tool of ["sha256sum", "shasum", "openssl"]) {
        it(`honors the ${tool} exit status even after it prints the matching digest`, {skip: noShell}, t => {
            const dir = temp(t);
            const digest = fixture(dir, "artifact");
            // Only the two digest helpers against known data and fake hash commands.
            const invoke = [fakeHashTools, helper("sha256_of"), helper("matches_binary_pin"),
                'matches_binary_pin artifact "$HASH_FIXTURE_PIN"'].join("\n");
            const env = {HASH_FIXTURE_TOOL: tool, HASH_FIXTURE_DIGEST: digest, HASH_FIXTURE_PIN: digest, HASH_FIXTURE_EXIT: "0"};
            assert.equal(run(invoke, dir, env).status, 0);
            assert.equal(run(invoke, dir, {...env, HASH_FIXTURE_EXIT: "7"}).status, 1);
            assert.notEqual(run(invoke, dir, {...env, HASH_FIXTURE_PIN: "0".repeat(64)}).status, 0);
            assert.notEqual(run(invoke, dir, {...env, HASH_FIXTURE_TOOL: ""}).status, 0);
        });
    }

    const pinCases = [
        {name: "matching", overrides: {}, expectedStatus: 0},
        {name: "not requested", overrides: {PIN: "", HASH_FIXTURE_TOOL: ""}, expectedStatus: 0},
        {name: "missing utility", overrides: {HASH_FIXTURE_TOOL: ""}, expectedStatus: 1,
            message: /No supported SHA-256 utility.*sha256sum, shasum and openssl/,
            exclude: /does not match|latest release may have changed/i},
        {name: "mismatched", overrides: {PIN: "0".repeat(64)}, expectedStatus: 1,
            message: /does not match the supplied --binary-sha256 digest[\s\S]*latest release may have changed/i,
            exclude: /No supported SHA-256 utility/},
        {name: "hash utility failed", overrides: {HASH_FIXTURE_EXIT: "7"}, expectedStatus: 1,
            message: /SHA-256 tool failed to produce a valid digest for --binary-sha256/,
            exclude: /No supported SHA-256 utility|latest release may have changed/i}
    ];
    for (const {name, overrides, expectedStatus, message, exclude} of pinCases) {
        it(`handles a binary pin when it is ${name}`, {skip: noShell}, t => {
            const dir = temp(t);
            const digest = fixture(dir, "artifact");
            const statuses = installer.match(/^(?:HASH_TOOL_MISSING_STATUS|BINARY_PIN_MISMATCH_STATUS)=\d+$/gm) ?? [];
            const invoke = [fakeHashTools, ...statuses, helper("sha256_of"), helper("matches_binary_pin"),
                'DOWNLOAD_TMP=artifact BINARY_SHA256="$PIN"',
                'rm() { [ "$*" = "-f artifact" ] || return 1; printf "%s\\n" "STAGING_CLEANED"; }',
                pinCheckBlock(), 'printf "%s\\n" "WOULD_CHECK_RELEASE_SUMS"'].join("\n");
            const result = run(invoke, dir, {
                HASH_FIXTURE_TOOL: "sha256sum", HASH_FIXTURE_DIGEST: digest,
                HASH_FIXTURE_EXIT: "0", PIN: digest, ...overrides
            });
            assert.equal(result.status, expectedStatus, result.output);
            if (expectedStatus === 0) {
                assert.match(result.output, /WOULD_CHECK_RELEASE_SUMS/);
                assert.doesNotMatch(result.output, /STAGING_CLEANED/);
            } else {
                assert.match(result.output, /STAGING_CLEANED/);
                assert.doesNotMatch(result.output, /WOULD_CHECK_RELEASE_SUMS|--allow-unverified/);
                assert.match(result.output, message);
                assert.doesNotMatch(result.output, exclude);
            }
        });
    }

    it("refuses a failing hash command even under the legacy opt-out", {skip: noShell}, t => {
        const dir = temp(t);
        const digest = fixture(dir, "artifact");
        const code = withoutComments(installer);
        const from = code.indexOf('if [ -z "$CHECKSUM_URL" ]; then');
        const to = code.indexOf('if ! chmod 755 "$DOWNLOAD_TMP"', from);
        assert.ok(from > 0 && to > from, "extract the checksum-only branch, before any permission or service changes");
        // No network and no filesystem effects: curl and rm are inert shell functions.
        const missingStatus = installer.match(/^HASH_TOOL_MISSING_STATUS=\d+$/m)?.[0] ?? "";
        const setup = [fakeHashTools, missingStatus, helper("sha256_of"),
            'CHECKSUM_URL=fixture BINARY_NAME=fixture DOWNLOAD_TMP=artifact ALLOW_UNVERIFIED=true',
            'curl() { printf "%s  fixture\\n" "$EXPECTED_FIXTURE_DIGEST"; }',
            'rm() { [ "$*" = "-f artifact" ]; }'].join("\n");
        const invoke = env => run(setup + "\n" + code.slice(from, to), dir, {EXPECTED_FIXTURE_DIGEST: digest, ...env});
        for (const [output, status] of [[digest, "7"], ["", "0"], ["invalid", "0"]]) {
            const result = invoke({HASH_FIXTURE_TOOL: "sha256sum", HASH_FIXTURE_DIGEST: output, HASH_FIXTURE_EXIT: status});
            assert.equal(result.status, 1, result.output);
            assert.match(result.output, /SHA-256 tool failed/);
            assert.doesNotMatch(result.output, /Checksum verified|Pass --allow-unverified/);
        }
        const absent = invoke({HASH_FIXTURE_TOOL: ""});
        assert.equal(absent.status, 0, absent.output);
        assert.match(absent.output, /no sha256 tool.*could not be verified/);
    });
});
