"""The session's table of root requests (root-requests.js) against the session agent and Root1's own table."""
import json
import pathlib
import re
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import authorization  # noqa: E402

AGENT = (ROOT / "subsystems/web-runtime/session-agent/src/main.rs").read_text()
SOURCE = (ROOT / "subsystems/web-runtime/apps/system-ui-server/src/server/helpers/root-requests.js").read_text()
REQUESTS = json.loads(SOURCE[SOURCE.index("ROOT_REQUESTS = ") + len("ROOT_REQUESTS = "):].rstrip().rstrip(";"))
# The person's own business with some values only (OWN_WITH in root-approvals.js); without them an administrator's.
SOMETIMES_OWN = {"login-screen-set", "sign-in-photo-remove", "user-manage"}
STORAGE = re.compile(r"(?:storage|sync-policy|home-sync|backup)-")


def user_first():
    body = AGENT[AGENT.index("fn is_user_first_operation"):]
    body = re.sub(r"//[^\n]*", "", body[:body.index("\n}\n")])
    return {name for name in re.findall(r'"([a-z][a-z-]+)"', body) if name not in ("profile", "password")}


def passed_on():
    """{request: Root1 method} of the session agent's call_root."""
    body = AGENT[AGENT.index("fn call_root("):]
    body = body[:body.index("\n}\n")]
    found = {}
    for arm in re.split(r'\n        (?=")', body)[1:]:
        names = re.match(r'(?:"[a-z-]+"(?:\s*\|\s*)?)+', arm)
        method = re.search(r'ROOT_IFACE,\s*"(\w+)"', arm)
        for name in re.findall(r'"([a-z-]+)"', names.group(0)):
            found[name] = method.group(1) if method else None
    return found


class RootRequestsTable(unittest.TestCase):
    def test_every_request_the_agent_passes_on_is_listed_once(self):
        listed = [*REQUESTS["own"], *REQUESTS["ownOrShared"], *REQUESTS["ownElse"], *REQUESTS["approval"]]
        self.assertEqual(len(listed), len(set(listed)))
        self.assertEqual(sorted(set(passed_on()) - set(listed)), [])

    def test_only_what_the_session_agent_lets_through_without_an_approval_is_the_person_s_own(self):
        own = {*REQUESTS["own"], *REQUESTS["ownOrShared"], *REQUESTS["ownElse"]}
        self.assertEqual(sorted(own - user_first() - {"android-box"}), [])
        self.assertEqual(sorted(user_first() - own - SOMETIMES_OWN), [])
        self.assertEqual({name for name in own if STORAGE.match(name)}, set(REQUESTS["ownOrShared"]))

    def test_what_root1_sometimes_wants_an_approval_for_is_not_listed_as_always_the_person_s_own(self):
        """Its everyone(...) rules open for the person at the screen, or for an administrator's approval."""
        rules = {name: authorization.TABLE.get(method) for name, method in passed_on().items()}
        depends = {name: set(rule.scopes) for name, rule in rules.items()
                   if getattr(rule, "access", None) == authorization.EVERYONE}
        self.assertTrue(depends)
        self.assertEqual({name: set(scopes) for name, scopes in REQUESTS["ownElse"].items()}, depends)
        for name in REQUESTS["own"]:
            rule = rules.get(name)
            self.assertFalse(getattr(rule, "access", None) == authorization.ADMINISTRATOR, name)

    def test_the_approvals_are_root1_s(self):
        self.assertEqual(set(REQUESTS["sharedApproval"]), set(authorization.STORAGE_ADMIN.scopes))
        for name, scopes in REQUESTS["approval"].items():
            rule = authorization.TABLE[passed_on()[name]]
            wanted = rule.scopes or ((rule.scope,) if rule.scope else ())
            if wanted:
                self.assertEqual(set(scopes), set(wanted), name)
            else:       # the method looks at the record first
                self.assertTrue(set(scopes) <= authorization.SCOPES, name)


if __name__ == "__main__":
    unittest.main()
