import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {parse} from 'yaml';
import {readSource} from '../helpers/source.js';
import {CPU_FLOOR_ARTIFACTS} from '../../scripts/release/windows-cpu-floor-evidence.mjs';

const read = (name) => readSource(`.github/workflows/${name}.yml`);
const workflow = (name) => parse(read(name));
const commands = (job) => (job.steps ?? []).map((step) => step.run ?? '').join('\n');
const uses = (job, prefix) => (job.steps ?? []).filter((step) => step.uses?.startsWith(prefix));
const SHA = 'a'.repeat(40);
const EXPIRED_DAYS = 8;
const HOURS_PER_DAY = 24;
const MINUTES_PER_HOUR = 60;
const SECONDS_PER_MINUTE = 60;
const MILLISECONDS_PER_SECOND = 1000;
const RELEASE_VERSION = '1.6.1';
const WINDOWS_STAMP = '1.6.1.4321';
const QUALIFICATION_RUN_ID = 123;
const QUALIFICATION_RUN_ATTEMPT = 1;
const REDUCED_SCOPE = 'owner-approved-reduced-v1.6.1';
const DEFERRED_WINDOWS_CHECKS = [
    'Windows native full verification with enforced outbound denial',
    'Windows native CPU-floor verification',
    'Disposable Windows MSI lifecycle acceptance'
];
const GATED_SCOPE = 'owner-approved-reduced-cpu-floor-gated';
const GATED_VERSION = '1.7.2';
const GATED_DEFERRED_CHECKS = [
    'Windows native full verification with enforced outbound denial',
    'Disposable Windows MSI lifecycle acceptance'
];
const EXECUTABLE_SHA256 = '1'.repeat(64);
const OTHER_SHA256 = '9'.repeat(64);
const MEBIBYTE = 1024 * 1024;
const CPU_FLOOR_EVIDENCE_LIMIT = 10 * MEBIBYTE;
// SHA-256 of the full legacy release body (version replaced by "<version>"), captured from the
// finalize workflow before the CPU-floor gate existed. Legacy releases must keep this exact text.
const LEGACY_RELEASE_BODY_SHA256 = 'cf5d49d9a593ed67062521a0aa856bfdb1bd815b553576f45e005a9aabfa2b74';
const QUALIFICATION_ARTIFACTS = [
    'MySpeed-windows-x64.exe', 'MySpeed-windows-x64-baseline.exe', 'MySpeed-linux-x64',
    'MySpeed-linux-x64-baseline', 'MySpeed-linux-arm64', 'MySpeed-macos-x64',
    'MySpeed-macos-arm64', 'MySpeed.zip', 'release-msi-MySpeed-installer.msi',
    'release-msi-MySpeed-installer-baseline.msi', 'release-static', 'qualified-oci-amd64',
    'qualified-oci-arm64', 'qualified-oci-index', 'release-qualification-manifest'
];

describe('read-only release qualification', () => {
    const expectedArtifacts = QUALIFICATION_ARTIFACTS.filter(name => name !== 'release-qualification-manifest');
    const executeArtifactPreflight = async (names, env = {}, size = () => 1024) => {
        const step = workflow('qualify-release').jobs.summary.steps
            .find(({name}) => name === 'Preflight immutable Actions artifact metadata');
        const artifacts = names.map((name, index) => ({name, id: index + 1, expired: false,
            size_in_bytes: size(name), digest: `sha256:${'b'.repeat(64)}`}));
        let written;
        await vm.runInNewContext(`(async () => {${step.with.script}})()`, {
            process: {env: {OUTPUT_PATH: 'synthetic-artifact-metadata.json', ...env}},
            context: {repo: {owner: 'synthetic', repo: 'fixture'}, runId: 1},
            require: name => {
                assert.equal(name, 'fs');
                return {writeFileSync: (_file, bytes) => { written = JSON.parse(bytes); }};
            },
            github: {paginate: async () => artifacts,
                rest: {actions: {listWorkflowRunArtifacts() {}}}}
        });
        return written;
    };

    it('preflights only the complete exact candidate artifact set and diagnoses extra build records', async () => {
        assert.equal((await executeArtifactPreflight(expectedArtifacts)).artifacts.length, expectedArtifacts.length);
        const buildRecord = 'synthetic-build.dockerbuild';
        for (const names of [
            expectedArtifacts.filter(name => !name.startsWith('qualified-oci-')).concat(buildRecord),
            expectedArtifacts.concat(buildRecord),
            expectedArtifacts.concat(expectedArtifacts[0]),
        ]) await assert.rejects(executeArtifactPreflight(names), error => {
            assert.match(error.message, /Actions artifact set mismatch/);
            assert.match(error.message, /expected.*qualified-oci-index/);
            assert.match(error.message, /received/);
            return true;
        });
    });

    it('expects the CPU-floor artifacts exactly when the CPU-floor job succeeded', async () => {
        const withCpuFloor = [...expectedArtifacts, ...CPU_FLOOR_ARTIFACTS];
        const succeeded = {CPU_FLOOR_RESULT: 'success'};
        assert.equal((await executeArtifactPreflight(withCpuFloor, succeeded)).artifacts.length, withCpuFloor.length);
        await assert.rejects(executeArtifactPreflight(expectedArtifacts, succeeded), /artifact set mismatch/);
        await assert.rejects(executeArtifactPreflight(withCpuFloor.slice(0, -1), succeeded), /artifact set mismatch/);
        for (const result of ['skipped', 'failure', 'cancelled', undefined])
            await assert.rejects(executeArtifactPreflight(withCpuFloor, {CPU_FLOOR_RESULT: result}),
                /artifact set mismatch/, String(result));
        await assert.rejects(executeArtifactPreflight(withCpuFloor, succeeded,
            name => name === 'qualified-windows-cpu-floor' ? CPU_FLOOR_EVIDENCE_LIMIT + 1 : 1024),
        /Unsafe Actions artifact metadata: qualified-windows-cpu-floor/);
        const step = workflow('qualify-release').jobs.summary.steps
            .find(({name}) => name === 'Preflight immutable Actions artifact metadata');
        assert.equal(step.env.CPU_FLOOR_RESULT, "${{ needs['cpu-floor'].result }}");
    });

    /*
     * Only a manual dispatch runs the CPU-floor guest: a pull-request merge commit is not the
     * commit the harness checked out, the guest costs about forty minutes of KVM time, and a pull
     * request manifest can never be promoted anyway.
     */
    it('runs the CPU readiness probe and the CPU-floor guest on every manual qualification', () => {
        const {jobs} = workflow('qualify-release');
        const readiness = jobs['cpu-readiness'];
        assert.equal(readiness.name, 'Windows CPU readiness probe');
        assert.equal(readiness.uses, './.github/workflows/windows-cpu-readiness.yml');
        assert.equal(readiness.if, "github.event_name == 'workflow_dispatch'");
        assert.deepEqual([readiness.needs].flat(), ['prepare']);
        const floor = jobs['cpu-floor'];
        assert.equal(floor.name, 'Windows CPU floor');
        assert.equal(floor.uses, './.github/workflows/windows-cpu-floor-candidate.yml');
        assert.equal(floor.if, "github.event_name == 'workflow_dispatch'");
        assert.deepEqual(floor.needs, ['prepare', 'binaries', 'cpu-readiness']);
        assert.deepEqual(floor.with, {
            source_sha: '${{ needs.prepare.outputs.sha }}',
            version: '${{ needs.prepare.outputs.version }}',
            windows_stamp: '${{ needs.prepare.outputs.windows_stamp }}',
            probe_artifact_id: "${{ needs['cpu-readiness'].outputs.probe_artifact_id }}",
            probe_artifact_digest: "${{ needs['cpu-readiness'].outputs.probe_artifact_digest }}",
            stage3_installer_confirmation: 'cadence-enter-before-setup-v3',
            caller_job_name: floor.name
        });
        assert.equal(floor.secrets, undefined);
    });

    it('seals both CPU-floor job results into the qualification evidence', () => {
        const summary = workflow('qualify-release').jobs.summary;
        for (const job of ['cpu-readiness', 'cpu-floor']) assert.ok(summary.needs.includes(job), job);
        const seal = summary.steps.find(({name}) => name === 'Seal complete successful qualification');
        assert.equal(seal.env.CPU_READINESS_RESULT, "${{ needs['cpu-readiness'].result }}");
        assert.equal(seal.env.CPU_FLOOR_RESULT, "${{ needs['cpu-floor'].result }}");
        assert.match(seal.run, /windowsCpuReadiness:process\.env\.CPU_READINESS_RESULT/);
        assert.match(seal.run, /windowsCpuFloor:process\.env\.CPU_FLOOR_RESULT/);
    });

    it('disables automatic Docker build-record uploads without weakening candidate provenance', () => {
        const job = workflow('build-docker').jobs.build;
        const builders = uses(job, 'docker/build-push-action@');
        assert.equal(builders.length, 1);
        assert.equal(builders[0].env?.DOCKER_BUILD_RECORD_UPLOAD, 'false');
        assert.match(builders[0].with.outputs, /type=oci/);
        assert.ok(uses(job, 'actions/upload-artifact@').some(step =>
            step.with.name === 'qualified-oci-${{ matrix.architecture }}'));
    });

    it('qualifies pull-request heads and explicitly selected immutable commits without write authority', () => {
        const source = read('qualify-release');
        const config = workflow('qualify-release');
        assert.ok(Object.hasOwn(config.on, 'pull_request'));
        assert.ok(config.on.workflow_dispatch.inputs.candidate_sha.required);
        assert.deepEqual(config.permissions, {actions: 'read', contents: 'read'});
        assert.doesNotMatch(source, /pull_request_target|secrets:\s*inherit|contents:\s*write/);
        assert.doesNotMatch(source, /createRelease|uploadReleaseAsset|deleteRelease|docker\/login-action|push:\s*true|git\s+(?:tag|push)/);
    });

    it('runs the full suite as the trusted Dependabot caller so the tests result is never skipped', () => {
        const config = workflow('qualify-release');
        // The qualification run owns the suite for a same-repo Dependabot PR; without this flag
        // test.yml's Dependabot guard skips every test job and the seal step below fails on
        // tests=skipped. It must stay set so the mandatory tests evidence is genuinely produced.
        assert.equal(config.jobs.tests.uses, './.github/workflows/test.yml');
        assert.equal(config.jobs.tests.with['dependabot-call'], true);
    });

    it('requires every test, binary, MSI, Docker and ICE result before publishing its manifest', () => {
        const config = workflow('qualify-release');
        const summary = config.jobs.summary;
        assert.equal(summary.if, '${{ always() }}');
        for (const job of ['prepare', 'tests', 'binaries', 'msi', 'docker', 'docker-index'])
            assert.ok(summary.needs.includes(job), job);
        assert.match(commands(summary), /qualification-manifest\.mjs create/);
        assert.match(commands(summary), /bun install --frozen-lockfile --ignore-scripts/);
        assert.match(JSON.stringify(summary), /needs\..*\.result/);
        assert.ok(uses(summary, 'actions/upload-artifact@').length);
    });

    it('builds MSI and OCI deliverables once, verifies them, and only uploads Actions artifacts', () => {
        const msi = workflow('build-msi');
        assert.deepEqual(Object.keys(msi.on.workflow_call.inputs).sort(), ['source_sha', 'version', 'windows_stamp']);
        assert.equal(msi.jobs['publish-msi'], undefined);
        assert.equal((msi.jobs['build-msi'].permissions ?? msi.permissions).contents, 'read');
        assert.match(commands(msi.jobs['build-msi']), /-sice:ICE61/);
        assert.match(commands(msi.jobs['build-msi']), /FileVersionInfo/);
        assert.match(commands(msi.jobs['build-msi']), /ProductVersion/);
        assert.match(commands(msi.jobs['build-msi']), /WINDOWS_STAMP/);
        assert.match(commands(msi.jobs['build-msi']), /msi-build-provenance\.json/);
        assert.ok(uses(msi.jobs['build-msi'], 'actions/upload-artifact@')[0].with.path.includes('.sha256'));
        assert.match(uses(msi.jobs['build-msi'], 'actions/upload-artifact@')[0].with.path,
            /ice-validation\.log\.sha256/);

        const docker = workflow('build-docker');
        assert.equal(docker.on.workflow_call.secrets, undefined);
        assert.deepEqual(Object.keys(docker.on.workflow_call.inputs).sort(), ['ref', 'version', 'windows_stamp']);
        const source = read('build-docker');
        assert.doesNotMatch(source, /docker\/login-action|push:\s*true|DOCKERHUB_/);
        assert.equal((docker.jobs.build.permissions ?? docker.permissions).contents, 'read');
        assert.match(source, /type=oci/);
        assert.match(source, /verify-image\.sh/);
        assert.match(source, /oci-provenance\.json/);
        assert.match(source, /skopeo copy --format v2s2 "oci-archive:\$OCI_ARCHIVE" docker-daemon:myspeed:verify/);
        assert.doesNotMatch(source, /skopeo copy --preserve-digests[^\n]*docker-daemon/);
        assert.match(source, /--container-inspect "\$EVIDENCE_ROOT\/container-inspect\.json"/);
        assert.match(source, /QUALIFICATION_EVIDENCE_DIRECTORY/);
        const imageVerifier = readSource('scripts/verify-image.sh');
        assert.match(imageVerifier, /qualification-summary\.json/);
        assert.match(readSource('scripts/qualification/collect-summary.mjs'),
            /`\$\{output\}\.sha256`/);
        assert.ok(uses(docker.jobs.build, 'actions/upload-artifact@').length);
    });

    it('keeps every local reusable workflow reference resolvable after retiring development deployment', () => {
        const release = workflow('qualify-release');
        const releaseUses = Object.values(release.jobs).map(({uses: value}) => value).filter(Boolean);
        assert.ok(releaseUses.includes('./.github/workflows/build-docker.yml'));
        assert.ok(workflow('create_release').jobs['publish-docker'].uses
            .endsWith('/publish-docker.yml'));
        assert.ok(releaseUses.includes('./.github/workflows/windows-cpu-floor-candidate.yml'));
        for (const [name, config] of ['qualify-release', 'create_release', 'merge-dependabot', 'windows-cpu-floor-branch']
            .map((name) => [name, workflow(name)])) {
            for (const job of Object.values(config.jobs)) {
                if (!job.uses?.startsWith('./.github/workflows/')) continue;
                assert.doesNotMatch(job.uses, /docker-dev|deploy_docker_dev/, name);
                assert.doesNotThrow(() => read(job.uses.slice('./.github/workflows/'.length, -4)));
            }
        }
    });
});

describe('trusted artifact-only promotion', () => {
    const executePromotionGuard = async (job, mutate = () => {}) => {
        const script = job.steps.find(({name}) => name === 'Revalidate promotion immediately before mutation').with.script;
        const manifest = {run: {id: QUALIFICATION_RUN_ID, attempt: QUALIFICATION_RUN_ATTEMPT},
            source: {repository: 'i7Gamer/MySpeed', sha: SHA, version: RELEASE_VERSION, windowsStamp: WINDOWS_STAMP},
            promotion: {eligible: true, blockers: [], scope: {id: REDUCED_SCOPE,
                deferredChecks: [...DEFERRED_WINDOWS_CHECKS]},
            evidence: {windowsNative: null, windowsCpuFloor: null, msiLifecycle: null}}};
        const env = {MANIFEST: 'fixture-manifest.json', RUN_ID: String(QUALIFICATION_RUN_ID),
            RUN_ATTEMPT: String(QUALIFICATION_RUN_ATTEMPT), SOURCE_SHA: SHA, VERSION: RELEASE_VERSION,
            WINDOWS_STAMP, DEFAULT_BRANCH: 'development'};
        const context = {repo: {owner: 'i7Gamer', repo: 'MySpeed'}, ref: 'refs/heads/development'};
        const run = {run_attempt: QUALIFICATION_RUN_ATTEMPT, event: 'workflow_dispatch', conclusion: 'success',
            path: '.github/workflows/qualify-release.yml', head_repository: {full_name: manifest.source.repository},
            head_sha: SHA, head_branch: 'development', created_at: new Date().toISOString()};
        const branch = {commit: {sha: SHA}};
        mutate({manifest, env, context, run, branch});
        const bytes = Buffer.from(JSON.stringify(manifest));
        const seal = createHash('sha256').update(bytes).digest('hex');
        await vm.runInNewContext(`(async () => {${script}})()`, {
            process: {env}, context,
            require: name => {
                if (name === 'crypto') return {createHash};
                assert.equal(name, 'fs');
                return {lstatSync: () => ({isFile: () => true, nlink: 1, size: bytes.length}),
                    readFileSync: file => {
                        if (file === env.MANIFEST) return bytes;
                        assert.equal(file, env.MANIFEST + '.sha256');
                        return seal;
                    }};
            },
            github: {rest: {
                actions: {getWorkflowRun: async () => ({data: run})},
                repos: {getBranch: async () => ({data: branch})}
            }}
        });
    };

    it('requires the exact release-only scope at all four pre-mutation boundaries', async () => {
        const jobs = [workflow('create_release').jobs['create-draft'],
            workflow('create_release').jobs['publish-assets'], workflow('publish-docker').jobs.publish,
            workflow('finalize-release').jobs.finalize];
        for (const job of jobs) {
            await assert.doesNotReject(executePromotionGuard(job));
            for (const version of ['1.7.0', '1.7.1'])
                await assert.doesNotReject(executePromotionGuard(job, ({manifest, env}) => {
                    manifest.source.version = env.VERSION = version;
                    manifest.source.windowsStamp = env.WINDOWS_STAMP = `${version}.4321`;
                    manifest.promotion.scope.id = `owner-approved-reduced-v${version}`;
                }));
            for (const version of ['1.6.2', '1.7.2', '1.8.0', '1.7.1-beta.1', '1.7.1\n'])
                await assert.rejects(executePromotionGuard(job, ({manifest, env}) => {
                    manifest.source.version = env.VERSION = version;
                    manifest.source.windowsStamp = env.WINDOWS_STAMP = `${version}.4321`;
                    manifest.promotion.scope.id = `owner-approved-reduced-v${version}`;
                }), /qualification|scope/i);
            await assert.rejects(executePromotionGuard(job, ({manifest, env}) => {
                manifest.source.version = env.VERSION = '1.7.0';
                manifest.source.windowsStamp = env.WINDOWS_STAMP = '1.7.0.4321';
            }), /qualification|scope/i);
            for (const mutate of [
                ({manifest}) => { delete manifest.promotion.scope; },
                ({manifest}) => { manifest.promotion.scope.id = 'full-native'; },
                ({manifest}) => { manifest.promotion.scope.deferredChecks = []; },
                ({manifest}) => { manifest.promotion.scope.deferredChecks.push('tests'); },
                ({manifest}) => { manifest.promotion.evidence.windowsNative = {status: 'passed'}; },
                ({manifest}) => { manifest.promotion.evidence.windowsCpuFloor = {status: 'passed'}; },
                ({manifest}) => { manifest.promotion.evidence.msiLifecycle = {status: 'passed'}; },
                ({manifest}) => { manifest.promotion.eligible = false; },
                ({manifest}) => { manifest.promotion.blockers = ['required check']; },
                ({manifest}) => { manifest.source.repository = 'fork/MySpeed'; },
                ({manifest, context, run}) => { context.repo.owner = 'fork';
                    manifest.source.repository = run.head_repository.full_name = 'fork/MySpeed'; },
                ({manifest, env}) => { manifest.source.version = env.VERSION = '1.6.2';
                    manifest.source.windowsStamp = env.WINDOWS_STAMP = '1.6.2.4321'; },
                ({run}) => { run.conclusion = 'failure'; },
                ({run}) => { run.event = 'pull_request'; },
                ({run}) => { run.run_attempt++; },
                ({run}) => { run.created_at = new Date(0).toISOString(); },
                ({branch}) => { branch.commit.sha = 'b'.repeat(40); }
            ]) await assert.rejects(executePromotionGuard(job, mutate), /qualification|scope/i);
        }
    });

    // A gated release: CPU-floor evidence passed on this run for both byte-identical Windows assets.
    const gate = (version = GATED_VERSION) => ({manifest, env}) => {
        manifest.source.version = env.VERSION = version;
        manifest.source.windowsStamp = env.WINDOWS_STAMP = `${version}.4321`;
        manifest.promotion.scope = {id: GATED_SCOPE, deferredChecks: [...GATED_DEFERRED_CHECKS]};
        manifest.releaseAssets = [
            {name: 'MySpeed-windows-x64-baseline.exe', sha256: EXECUTABLE_SHA256},
            {name: 'MySpeed-windows-x64.exe', sha256: EXECUTABLE_SHA256},
            {name: 'MySpeed.zip', sha256: OTHER_SHA256}
        ];
        manifest.promotion.evidence.windowsCpuFloor = {status: 'passed', executableSha256: EXECUTABLE_SHA256,
            sourceSha: SHA, runId: QUALIFICATION_RUN_ID, runAttempt: QUALIFICATION_RUN_ATTEMPT,
            guestCpu: {model: 'Westmere-v2', avx: false, avx2: false}};
    };
    const gated = (mutate, version) => (fixture) => {
        gate(version)(fixture);
        mutate(fixture);
    };

    it('accepts a CPU-floor gated release only with passed evidence for both published executables', async () => {
        const jobs = [workflow('create_release').jobs['create-draft'],
            workflow('create_release').jobs['publish-assets'], workflow('publish-docker').jobs.publish,
            workflow('finalize-release').jobs.finalize];
        for (const job of jobs) {
            for (const version of [GATED_VERSION, '1.7.10', '1.8.0', '2.0.0'])
                await assert.doesNotReject(executePromotionGuard(job, gate(version)), version);
            for (const [defect, mutate] of [
                ['no CPU-floor evidence', ({manifest}) => { manifest.promotion.evidence.windowsCpuFloor = null; }],
                ['missing evidence block', ({manifest}) => { delete manifest.promotion.evidence; }],
                ['failed CPU-floor evidence', ({manifest}) => {
                    manifest.promotion.evidence.windowsCpuFloor.status = 'failed'; }],
                ['evidence from another run', ({manifest}) => {
                    manifest.promotion.evidence.windowsCpuFloor.runId = QUALIFICATION_RUN_ID + 1; }],
                ['evidence from another attempt', ({manifest}) => {
                    manifest.promotion.evidence.windowsCpuFloor.runAttempt = QUALIFICATION_RUN_ATTEMPT + 1; }],
                ['evidence from another commit', ({manifest}) => {
                    manifest.promotion.evidence.windowsCpuFloor.sourceSha = 'b'.repeat(40); }],
                ['a tested executable that is not the x64 asset', ({manifest}) => {
                    manifest.releaseAssets[1].sha256 = OTHER_SHA256; }],
                ['a tested executable that is not the baseline asset', ({manifest}) => {
                    manifest.releaseAssets[0].sha256 = OTHER_SHA256; }],
                ['a missing Windows asset', ({manifest}) => { manifest.releaseAssets.splice(1, 1); }],
                ['a duplicated Windows asset', ({manifest}) => {
                    manifest.releaseAssets.push({...manifest.releaseAssets[0]}); }],
                ['no release assets', ({manifest}) => { delete manifest.releaseAssets; }],
                ['a malformed executable digest', ({manifest}) => {
                    for (const asset of manifest.releaseAssets) asset.sha256 = 'not-a-digest';
                    manifest.promotion.evidence.windowsCpuFloor.executableSha256 = 'not-a-digest'; }],
                ['an AVX guest', ({manifest}) => { manifest.promotion.evidence.windowsCpuFloor.guestCpu.avx = true; }],
                ['an AVX2 guest', ({manifest}) => { manifest.promotion.evidence.windowsCpuFloor.guestCpu.avx2 = true; }],
                ['no guest CPU record', ({manifest}) => { delete manifest.promotion.evidence.windowsCpuFloor.guestCpu; }],
                ['the CPU-floor check still deferred', ({manifest}) => {
                    manifest.promotion.scope.deferredChecks = [...DEFERRED_WINDOWS_CHECKS]; }],
                ['an extra deferred check', ({manifest}) => { manifest.promotion.scope.deferredChecks.push('tests'); }],
                ['the legacy scope id on a later release', ({manifest}) => {
                    manifest.promotion.scope.id = `owner-approved-reduced-v${manifest.source.version}`; }],
                ['native Windows evidence claimed', ({manifest}) => {
                    manifest.promotion.evidence.windowsNative = {status: 'passed'}; }],
                ['MSI lifecycle evidence claimed', ({manifest}) => {
                    manifest.promotion.evidence.msiLifecycle = {status: 'passed'}; }],
                ['an ineligible manifest', ({manifest}) => { manifest.promotion.eligible = false; }],
                ['a fork repository', ({manifest}) => { manifest.source.repository = 'fork/MySpeed'; }]
            ]) await assert.rejects(executePromotionGuard(job, gated(mutate)), /qualification|scope/i, defect);
            for (const version of ['1.7.1', '1.7.0', '1.6.1', '1.6.2', '1.7.2-beta.1', '01.7.2', '1.7.2\n'])
                await assert.rejects(executePromotionGuard(job, gate(version)), /qualification|scope/i, version);
        }
    });

    const executeRunGate = async (overrides = {}) => {
        const config = workflow('create_release');
        const script = config.jobs.validate.steps.find((step) => step.name
            === 'Validate qualification run provenance').with.script;
        const repository = 'i7Gamer/MySpeed';
        const run = {
            run_attempt: 1, event: 'workflow_dispatch', conclusion: 'success',
            path: '.github/workflows/qualify-release.yml', head_repository: {full_name: repository},
            head_sha: SHA, head_branch: 'main', created_at: new Date().toISOString(),
            ...overrides.run
        };
        const branchSha = overrides.branchSha ?? SHA;
        return vm.runInNewContext(`(async () => {${script}})()`, {
            process: {env: {RUN_ID: '123', RUN_ATTEMPT: '1', SOURCE_SHA: SHA,
                DEFAULT_BRANCH: 'main', ...overrides.env}},
            context: {repo: {owner: 'i7Gamer', repo: 'MySpeed'}, ref: overrides.ref ?? 'refs/heads/main',
                sha: overrides.workflowSha ?? SHA},
            require: (name) => {
                assert.equal(name, 'fs');
                return {writeFileSync() {}};
            },
            github: {paginate: async () => overrides.artifacts ?? QUALIFICATION_ARTIFACTS.map((name, index) => ({
                name, id: index + 1, expired: false, size_in_bytes: 1024,
                digest: `sha256:${'b'.repeat(64)}`
            })), rest: {
                actions: {getWorkflowRun: async () => ({data: run})},
                repos: {getBranch: async () => ({data: {commit: {sha: branchSha}}})}
            }}
        });
    };

    it('accepts only a specific qualification run attempt and immutable source identity', () => {
        const config = workflow('create_release');
        assert.deepEqual(Object.keys(config.on.workflow_dispatch.inputs).sort(),
            ['candidate_sha', 'qualification_run_attempt', 'qualification_run_id', 'version', 'windows_stamp']);
        const validate = config.jobs.validate;
        assert.equal((validate.permissions ?? config.permissions).actions, 'read');
        assert.match(commands(validate), /qualification-manifest\.mjs validate/);
        assert.match(commands(validate), /promotion\.eligible/);
        assert.match(JSON.stringify(validate), /workflow_dispatch/);
        assert.match(JSON.stringify(validate), /qualify-release\.yml/);
        assert.match(JSON.stringify(validate), /expired|created_at|createdAt/i);
    });

    it('keeps candidate execution and compilers out of every job with write credentials', () => {
        const source = read('create_release');
        assert.doesNotMatch(source, /build-binaries\.yml|build-msi\.yml|build-docker\.yml|bun build|candle|light|docker build/);
        const config = workflow('create_release');
        for (const [name, job] of Object.entries(config.jobs)) {
            const permissions = job.permissions ?? config.permissions ?? {};
            if (permissions.contents !== 'write' && !job.environment) continue;
            assert.equal(uses(job, 'actions/checkout@').length, 0, name);
            assert.doesNotMatch(commands(job), /(?:node|bun)\s+[^\n]*scripts\/|\.\/(?:MySpeed|install|chooser)|npm\s|candle|light|docker\s+run/, name);
        }
    });

    it('grants manifest read permission through both reusable publication calls', () => {
        const callers = workflow('create_release').jobs;
        for (const [name, contents] of [['publish-docker', 'read'], ['finalize-release', 'write']]) {
            const required = {actions: 'read', contents};
            assert.deepEqual(callers[name].permissions, required, `${name} caller permission ceiling`);
            const callee = workflow(name);
            assert.deepEqual(callee.permissions, required, `${name} workflow permissions`);
            for (const job of Object.values(callee.jobs))
                assert.deepEqual(job.permissions ?? callee.permissions, required, `${name} nested job permissions`);
        }
    });

    it('pins trusted validation code to the already-proven workflow commit', () => {
        const validate = workflow('create_release').jobs.validate;
        const checkout = uses(validate, 'actions/checkout@')[0];
        assert.equal(checkout.with.ref, '${{ github.sha }}');
        assert.match(commands(validate), /git rev-parse HEAD/);
        assert.match(commands(validate), /GITHUB_SHA/);
        assert.doesNotMatch(JSON.stringify(checkout.with), /default_branch/);
        assert.match(commands(validate), /bun install --frozen-lockfile --ignore-scripts/);
        for (const [name, job] of Object.entries(workflow('create_release').jobs)) {
            if (name === 'validate' || !job.environment) continue;
            assert.doesNotMatch(commands(job), /(?:bun|npm|pnpm|yarn) install/, name);
        }
    });

    it('rechecks freshness, default head and eligibility after approval before every mutation', () => {
        const guarded = [
            [workflow('create_release').jobs['create-draft'], 'Create tag and draft release'],
            [workflow('create_release').jobs['publish-assets'], 'Upload fixed validated release payloads'],
            [workflow('publish-docker').jobs.publish, 'Login to Docker Hub'],
            [workflow('finalize-release').jobs.finalize, 'Generate notes and publish the existing draft']
        ];
        for (const [job, mutationName] of guarded) {
            const guardIndex = job.steps.findIndex(({name}) => name === 'Revalidate promotion immediately before mutation');
            const mutationIndex = job.steps.findIndex(({name}) => name === mutationName);
            assert.ok(guardIndex >= 0 && guardIndex < mutationIndex, mutationName);
            const guard = job.steps[guardIndex].with.script;
            assert.match(guard, /getWorkflowRun/);
            assert.match(guard, /getBranch/);
            assert.match(guard, /promotion\.eligible/);
            assert.match(guard, /created_at/);
        }
        const finalize = workflow('finalize-release').jobs.finalize.steps.find(({name}) =>
            name === 'Generate notes and publish the existing draft');
        assert.match(finalize.with.script, /getRef/);
        assert.equal(finalize.env.SOURCE_SHA, '${{ inputs.candidate_sha }}');
        const dockerSteps = workflow('publish-docker').jobs.publish.steps;
        const installIndex = dockerSteps.findIndex(({name}) => name === 'Install OCI transport without registry credentials');
        const loginIndex = dockerSteps.findIndex(({name}) => name === 'Login to Docker Hub');
        assert.ok(installIndex >= 0 && installIndex < loginIndex);
        assert.doesNotMatch(dockerSteps.slice(loginIndex).map(({run = ''}) => run).join('\n'), /apt-get/);
    });

    it('rejects failed, skipped, fork, stale, expired and non-default qualification runs', async () => {
        await assert.doesNotReject(executeRunGate());
        const old = new Date(Date.now() - EXPIRED_DAYS * HOURS_PER_DAY * MINUTES_PER_HOUR
            * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND).toISOString();
        for (const defect of [
            {run: {conclusion: 'failure'}}, {run: {conclusion: 'skipped'}},
            {run: {event: 'pull_request'}}, {run: {head_repository: {full_name: 'fork/MySpeed'}}},
            {run: {run_attempt: 2}},
            {run: {head_sha: 'b'.repeat(40)}}, {run: {created_at: old}},
            {run: {path: '.github/workflows/other.yml'}}, {ref: 'refs/heads/feature'},
            {branchSha: 'b'.repeat(40)},
            {artifacts: []},
            {artifacts: QUALIFICATION_ARTIFACTS.map((name, index) => ({name, id: index + 1,
                expired: false, size_in_bytes: Number.MAX_SAFE_INTEGER,
                digest: `sha256:${'b'.repeat(64)}`}))}
        ]) await assert.rejects(executeRunGate(defect), /qualification|trusted|stale|expired|default|artifact/i);
    });

    it('admits exactly the base artifact set or the base set plus every CPU-floor artifact', async () => {
        const records = (names, size = () => 1024) => names.map((name, index) => ({name, id: index + 1,
            expired: false, size_in_bytes: size(name), digest: `sha256:${'b'.repeat(64)}`}));
        await assert.doesNotReject(executeRunGate({artifacts: records(QUALIFICATION_ARTIFACTS)}));
        await assert.doesNotReject(executeRunGate({artifacts: records([...QUALIFICATION_ARTIFACTS,
            ...CPU_FLOOR_ARTIFACTS])}));
        for (const names of [
            [...QUALIFICATION_ARTIFACTS, ...CPU_FLOOR_ARTIFACTS.slice(1)],
            [...QUALIFICATION_ARTIFACTS, 'windows-cpu-readiness-evidence'],
            [...QUALIFICATION_ARTIFACTS, ...CPU_FLOOR_ARTIFACTS, 'windows-cpu-floor-extra'],
            [...QUALIFICATION_ARTIFACTS, ...CPU_FLOOR_ARTIFACTS].filter(name => name !== 'release-qualification-manifest')
        ]) await assert.rejects(executeRunGate({artifacts: records(names)}), /artifact/i);
        await assert.rejects(executeRunGate({artifacts: records([...QUALIFICATION_ARTIFACTS, ...CPU_FLOOR_ARTIFACTS],
            name => name === 'qualified-windows-cpu-floor' ? CPU_FLOOR_EVIDENCE_LIMIT + 1 : 1024)}), /artifact/i);
    });

    const executeReleaseNotes = async (manifest, version) => {
        const step = workflow('finalize-release').jobs.finalize.steps
            .find(({name}) => name === 'Generate notes and publish the existing draft');
        let body;
        await vm.runInNewContext(`(async () => {${step.with.script}})()`, {
            process: {env: {RELEASE_ID: '42', SOURCE_SHA: SHA, VERSION: version, MANIFEST: 'fixture-manifest.json'}},
            context: {repo: {owner: 'i7Gamer', repo: 'MySpeed'}},
            require: name => {
                assert.equal(name, 'fs');
                return {readFileSync: file => {
                    assert.equal(file, 'fixture-manifest.json');
                    return Buffer.from(JSON.stringify(manifest));
                }};
            },
            github: {rest: {
                repos: {
                    getRelease: async () => ({data: {draft: true, tag_name: `v${version}`, target_commitish: 'development'}}),
                    generateReleaseNotes: async () => ({data: {body: 'GENERATED NOTES'}}),
                    updateRelease: async (request) => { body = request.body; }
                },
                git: {getRef: async () => ({data: {object: {type: 'commit', sha: SHA}}})}
            }}
        });
        return body;
    };

    const notesManifest = (scopeId, model = 'Westmere-v2') => ({promotion: {scope: {id: scopeId},
        evidence: {windowsCpuFloor: scopeId === GATED_SCOPE ? {status: 'passed', guestCpu: {model}} : null}}});

    it('keeps the legacy release text byte-identical for every legacy release', async () => {
        for (const version of ['1.6.1', '1.7.0', '1.7.1']) {
            const body = await executeReleaseNotes(notesManifest(`owner-approved-reduced-v${version}`), version);
            assert.equal(createHash('sha256').update(body.replaceAll(version, '<version>')).digest('hex'),
                LEGACY_RELEASE_BODY_SHA256, version);
        }
    });

    // Legacy releases shipped on Bun 1.4.2 and keep saying so (above); a gated
    // release ships on 1.4.4, the first Bun with the CVE-2026-111497 fix.
    it('names the patched Bun floor for a gated release', async () => {
        const body = await executeReleaseNotes(notesManifest(GATED_SCOPE), GATED_VERSION);
        assert.match(body, /MySpeed\.zip\) \(requires Bun 1\.4\.4 or newer\)/);
        assert.match(body, /Source installs require Bun 1\.4\.4 or newer/);
        assert.doesNotMatch(body, /1\.4\.2/);
    });

    it('describes the installer chooser as informational and requires Docker to be installed first', async () => {
        const body = await executeReleaseNotes(notesManifest(GATED_SCOPE), GATED_VERSION);
        const chooser = 'https://github.com/i7Gamer/MySpeed/releases/download/v' + GATED_VERSION + '/chooser.sh';
        assert.ok(body.includes('[Installation chooser (instructions only)](' + chooser + ')'));
        assert.match(body, /The chooser only shows instructions\. Install Docker Engine and the Compose plugin before running the Docker setup\./);
        assert.doesNotMatch(body, /\[Installer chooser\]/);
    });

    it('describes the verified CPU floor only for a gated release, naming its scope and guest model', async () => {
        const body = await executeReleaseNotes(notesManifest(GATED_SCOPE), GATED_VERSION);
        assert.match(body, /owner-approved-reduced-cpu-floor-gated qualification scope/);
        assert.match(body, /KVM guest on the Westmere-v2 CPU model with AVX and AVX2 disabled \(SSE4\.2\/POPCNT present\)/);
        assert.match(body, /Both Windows executables are byte-identical; the baseline filenames are compatibility aliases\./);
        assert.match(body, /these two checks are deferred, not passed/);
        assert.doesNotMatch(body, /AVX-disabled Windows CPU-floor execution is not verified|AVX-disabled Windows execution remains unverified/);
        assert.doesNotMatch(body, /Nehalem floor|floor (?:is )?verified on Nehalem/i);
        assert.doesNotMatch(body, /owner-approved-reduced-v1\.7\.2/);
        assert.ok(body.endsWith('GENERATED NOTES'));
        for (const model of ['Westmere v2', 'Westmere-v2<script>', '', null])
            await assert.rejects(executeReleaseNotes(notesManifest(GATED_SCOPE, model), GATED_VERSION),
                /guest CPU model/i, String(model));
        await assert.rejects(executeReleaseNotes({promotion: {scope: {id: GATED_SCOPE},
            evidence: {windowsCpuFloor: null}}}, GATED_VERSION), /guest CPU model/i);
    });

    it('publishes exact OCI archives without rebuilding and finalizes only after asset and image gates', () => {
        const docker = read('publish-docker');
        assert.doesNotMatch(docker, /build-push-action|actions\/checkout/);
        assert.match(docker, /skopeo copy --all --preserve-digests/);
        assert.match(docker, /oci-archive:\$archive:myspeed/);
        assert.doesNotMatch(docker, /imagetools create/);
        assert.match(docker, /qualification_run_id/);

        const config = workflow('create_release');
        assert.ok(config.jobs['finalize-release'].needs.includes('publish-assets'));
        assert.ok(config.jobs['finalize-release'].needs.includes('publish-docker'));
        assert.equal(config.jobs['publish-assets'].environment, 'release-production');
        assert.equal(workflow('publish-docker').jobs.publish.environment, 'release-production');
    });
});
