"""CI/release hygiene pins (stage 1, part B).

These are text pins on purpose: the workflows and install strings are
the behaviour here, and a silent regression (a floating runner image,
an overwriting release upload, an unpinned dependency install, an
unpinned source build) would only surface at release time. No YAML
parser is used — PyYAML is not a dependency of this repo or its CI.
"""
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")


def read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as fh:
        return fh.read()


class TestCiHygiene(unittest.TestCase):
    def test_test_workflow_pinned_runner_timeout_and_secret_scan(self):
        ci = read(".github", "workflows", "test.yml")
        self.assertNotIn("runs-on: ubuntu-latest", ci)
        # Both the gating job and the coverage job.
        self.assertEqual(ci.count("runs-on: ubuntu-24.04"), 2)
        self.assertIn("timeout-minutes: 30", ci)
        self.assertIn("Secret scan (tracked files)", ci)
        self.assertIn("git grep", ci)
        # Actions stay pinned to full commit SHAs.
        for uses in re.findall(r"uses: (\S+)", ci):
            self.assertRegex(uses, r"@[0-9a-f]{40}$", uses)

    def test_coverage_is_report_only_and_dependency_free(self):
        ci = read(".github", "workflows", "test.yml")
        self.assertIn("coverage (report-only)", ci)
        self.assertIn("continue-on-error: true", ci)
        # Stdlib trace + Node built-in coverage; nothing pip/npm
        # installed for coverage (no unpinned tool in the chain).
        self.assertIn("python -m trace --count --summary --missing", ci)
        self.assertIn("--experimental-test-coverage", ci)
        self.assertNotIn("pip install", ci)
        self.assertNotIn("coverage.py", ci)

    def test_dependabot_covers_actions_and_npm(self):
        dep = read(".github", "dependabot.yml")
        self.assertIn("package-ecosystem: github-actions", dep)
        self.assertIn("package-ecosystem: npm", dep)
        self.assertIn("directory: /connectors/telegram/server-relay", dep)

    def test_release_asset_is_immutable_and_tag_based(self):
        rel = read(".github", "workflows", "release-asset.yml")
        # Tag-triggered (plus manual dispatch naming an existing tag),
        # never a hardcoded version, never overwriting a published asset.
        self.assertIn('tags: ["v*"]', rel)
        self.assertNotIn("branches: [main]", rel)
        self.assertNotIn("v3.9.2", rel)
        self.assertNotIn("--" + "clobber", rel)
        self.assertIn("already has", rel)
        self.assertIn("immutable", rel)
        self.assertIn("timeout-minutes:", rel)
        self.assertIn("runs-on: ubuntu-24.04", rel)
        # Checksum published and self-verified; provenance attested by
        # a SHA-pinned action with the permissions it needs.
        self.assertIn('sha256sum "$ASSET" > "$ASSET.sha256"', rel)
        self.assertIn('sha256sum -c "$ASSET.sha256"', rel)
        self.assertRegex(rel, r"uses: actions/attest@[0-9a-f]{40} ")
        self.assertIn("subject-path:", rel)
        for perm in ("contents: write", "id-token: write",
                     "attestations: write"):
            self.assertIn(perm, rel)

    def test_no_unpinned_npm_install_anywhere(self):
        # npm ci installs exactly package-lock.json; every doc and code
        # string that tells a server to install relay deps must use it.
        needle = "npm " + "install"
        for parts in (("README.md",),
                      ("connectors", "telegram", "docs",
                       "server-browser-setup.md"),
                      ("connectors", "telegram", "server-relay",
                       "README.md"),
                      ("connectors", "telegram", "server-relay", "test",
                       "smoke.test.mjs"),
                      ("connectors", "telegram", "bin", "telegram.py"),
                      (".github", "workflows", "test.yml"),
                      (".github", "workflows", "release-asset.yml")):
            self.assertNotIn(needle, read(*parts), parts)
        self.assertIn("npm ci", read("README.md"))
        self.assertIn("server-relay && npm ci &&",
                      read("connectors", "telegram", "bin", "telegram.py"))

    def test_source_fallback_pin_matches_release_build_pin(self):
        rel = read(".github", "workflows", "release-asset.yml")
        setup = read("connectors", "telegram", "hooks",
                     "file-bot-setup.sh")
        rel_pin = re.search(r"BOT_API_COMMIT: ([0-9a-f]{40})", rel).group(1)
        setup_pin = re.search(r'BOT_API_COMMIT="([0-9a-f]{40})"',
                              setup).group(1)
        self.assertEqual(rel_pin, setup_pin)
        # Fallback fetches/checks out/verifies the pin and the pinned
        # submodule; it never builds floating HEAD.
        self.assertIn('fetch --depth 1 origin "$BOT_API_COMMIT"', setup)
        self.assertIn('checkout --detach "$BOT_API_COMMIT"', setup)
        self.assertIn("submodule update --init --recursive --depth 1",
                      setup)
        self.assertNotIn("git clone --recursive", setup)


if __name__ == "__main__":
    unittest.main()
