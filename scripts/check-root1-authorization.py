#!/usr/bin/env python3
"""Root decides: every org.appmage.Root1 method has one authorization class, and Root1 checks it.

The rule: project/docs/architecture/specs/privilege-elevation-and-root-execution.md. Run by the
build, `just sync` and scripts/test-all.sh; tests/root1/test_contract.py runs the same checks and
proves with small broken copies that each of them can fail. Needs only Python: nothing is started
and no bus is used."""
from __future__ import annotations

import ast
import pathlib
import re
import subprocess
import sys
import types

ROOT = pathlib.Path(__file__).resolve().parents[1]
LIB = "mkosi.extra/usr/lib/appmage"
FACADE = f"{LIB}/appmage-dbus-server.py"
TABLE = f"{LIB}/appmage_dbus_server/authorization.py"
AGENT = "subsystems/web-runtime/session-agent/src/main.rs"
RULES = "mkosi.extra/usr/share/polkit-1/rules.d/35-appmage-session-agent.rules"
POLICIES = "mkosi.extra/usr/share/polkit-1/actions"
PACKAGES = ("appmage_dbus_server", "appmage_storage_server", "appmage_security_server", "appmage_disk_server")
# Requests that let a program of the person open an approval. Not even the name comes back.
RETIRED = ("SessionElevation" + "Notify", "SessionOneTimeGrant" + "Notify")
# What changes the computer for everybody signed in. A method that reaches one of these is never user-first or own-resource.
FOR_EVERYBODY = {"reboot", "soft-reboot", "kexec", "poweroff", "halt", "suspend", "hibernate"}
HELPER = "self.run_helper"  # installs, starts, stops or removes a subsystem
HELPER_READS = {"list", "status"}  # its first argument, written out; anything else counts as a change
# Found by this check and not yet moved to another class. Only ever shortened: a name that no longer needs it fails.
TO_MOVE = set()
# What an own-resource method must reach: a comparison with the record's owner.
OWNER_CHECKS = {"authorize", "owns"}


def load_table():
    """The real table. dbus is only imported by name there, so an empty stand-in is enough."""
    sys.path.insert(0, str(ROOT / LIB))
    had = "dbus" in sys.modules
    if not had:
        sys.modules["dbus"] = types.ModuleType("dbus")
    try:
        from appmage_dbus_server import authorization
        return authorization
    finally:
        sys.path.pop(0)
        if not had:
            del sys.modules["dbus"]


def dotted(node):
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    return ".".join([node.id, *reversed(parts)]) if isinstance(node, ast.Name) else ""


def calls(node):
    return [item for item in ast.walk(node) if isinstance(item, ast.Call)]


def functions(node):
    return [item for item in node.body if isinstance(item, ast.FunctionDef)]


def facade_methods(tree):
    """{class node: [exported method nodes]}"""
    found = {}
    for cls in [item for item in ast.walk(tree) if isinstance(item, ast.ClassDef)]:
        exported = [method for method in functions(cls) if any(
            dotted(getattr(mark, "func", mark)) == "dbus.service.method" for mark in method.decorator_list)]
        if exported:
            found[cls] = exported
    return found


def check_table(facade, authorization):
    """Each method has one class, the check is in front of every one, and each class is complete."""
    problems, exported = [], []
    for cls, methods in facade_methods(ast.parse(facade)).items():
        exported += [method.name for method in methods]
        if "authorization.enforce" not in [dotted(mark) for mark in cls.decorator_list]:
            problems.append(f"{cls.name}: exported methods without @authorization.enforce")
        if "authorization.RootAuthorization" not in [dotted(base) for base in cls.bases]:
            problems.append(f"{cls.name}: does not use authorization.RootAuthorization")
        problems += [f"{method.name}: needs sender_keyword=\"sender\", its class asks who is calling" for method in methods
                     if method.name in authorization.TABLE
                     and authorization.TABLE[method.name].access != authorization.PUBLIC_READ
                     and "sender" not in [arg.arg for arg in method.args.args]]
    problems += [f"{name}: exported twice" for name in sorted({n for n in exported if exported.count(n) > 1})]
    problems += [f"{name}: no class in the authorization table (appmage_dbus_server/authorization.py)"
                 for name in sorted(set(exported) - set(authorization.TABLE))]
    problems += [f"{name}: in the authorization table, but not a Root1 method"
                 for name in sorted(set(authorization.TABLE) - set(exported))]
    for name, rule in authorization.TABLE.items():
        if rule.access == authorization.PUBLIC_READ and not rule.reason:
            problems.append(f"{name}: public-read needs a reason")
        if rule.access == authorization.USER_FIRST and not rule.reason:
            problems.append(f"{name}: user-first needs a reason: any account can call it, so why does it reach nobody else?")
        if rule.access in (authorization.ADMINISTRATOR, authorization.EVERYONE) and not rule.scopes and rule.decide is None:
            problems.append(f"{name}: {rule.access} needs the approvals (scopes) that cover it")
        if rule.access == authorization.ONE_TIME and not rule.scope:
            problems.append(f"{name}: one-time needs its scope")
    return problems


def check_table_source(source):
    """A name written twice in the table: Python would silently keep the last."""
    names = []
    for node in ast.parse(source).body:
        if isinstance(node, ast.Assign) and dotted(node.targets[0]) == "TABLE" and isinstance(node.value, ast.Dict):
            for key, value in zip(node.value.keys, node.value.values):
                if key is not None:
                    names.append(key.value)
                elif isinstance(value, ast.DictComp):
                    names += [item.value for item in value.generators[0].iter.elts]
    return [f"{name}: twice in the authorization table" for name in sorted({n for n in names if names.count(n) > 1})]


def check_polkit(rules, authorization):
    """Rule 35 says yes to what root has already checked, so each action in it needs such a method."""
    used = {rule.action for rule in (*authorization.TABLE.values(), *vars(authorization).values())
            if isinstance(rule, authorization.Rule)
            and rule.access in (authorization.ADMINISTRATOR, authorization.ONE_TIME, authorization.USER_FIRST, authorization.EVERYONE)}
    return [f"{action}: allowed in 35-appmage-session-agent.rules, but no Root1 method uses it"
            for action in sorted(set(re.findall(r'"(org\.appmage\.[a-z0-9.-]+)"', rules)) - used)]


def check_defaults(policies, authorization):
    """Where polkit asks for the administrator's password itself, its own default must ask: a "yes" there would
    let an administrator's program through without one."""
    defaults = {found[1]: found[2] for found in re.finditer(r'<action id="([^"]+)">.*?<defaults>(.*?)</defaults>', policies, re.S)}
    problems = []
    for name, rule in authorization.TABLE.items():
        asks = rule.access in (authorization.ADMINISTRATOR, authorization.ONE_TIME, authorization.EVERYONE) \
            and rule.others == authorization.POLKIT or rule.administrators
        if asks and ">yes<" in defaults.get(rule.action, ">yes<"):
            problems.append(f"{name}: polkit lets {rule.action} through without a password")
    return problems


def check_reach(facade, modules, authorization, to_move=TO_MOVE):
    """A method any account can call without a password never changes the computer for everybody."""
    classes, scopes, problems, found = {}, {}, [], set()
    for source in modules.values():
        tree = ast.parse(source)
        for cls in [item for item in tree.body if isinstance(item, ast.ClassDef)]:
            classes[cls.name] = cls
            scopes[cls.name] = {item.name: item for item in functions(tree)}
    for cls, methods in facade_methods(ast.parse(facade)).items():
        classes[cls.name], scopes[cls.name] = cls, {}
        owners = {dotted(node.targets[0]): dotted(node.value.func) for node in ast.walk(cls)
                  if isinstance(node, ast.Assign) and isinstance(node.value, ast.Call)}
        for method in methods:
            rule = authorization.TABLE.get(method.name)
            if rule is None or rule.access not in (authorization.USER_FIRST, authorization.OWN_RESOURCE, authorization.PUBLIC_READ):
                continue
            what = changes_everybody(classes, scopes, owners, cls.name, method.name)
            if what:
                found.add(method.name)
                if method.name not in to_move:
                    problems.append(f"{method.name}: {rule.access}, but it reaches {what}, which changes the computer for everybody; "
                                    "use everyone(...) or administrator(...)")
    return problems + [f"{name}: listed in TO_MOVE, but no longer needs it" for name in sorted(to_move - found)]


def changes_everybody(classes, scopes, owners, facade_class, start):
    todo, seen = [(facade_class, start)], set()
    while todo:
        place = todo.pop()
        cls = classes.get(place[0])
        if place in seen or cls is None:
            continue
        seen.add(place)
        node = {item.name: item for item in functions(cls)}.get(place[1]) or scopes[place[0]].get(place[1])
        if node is None:
            continue
        for call in calls(node):
            name = dotted(call.func)
            if name in (HELPER, "self.service.run_helper"):
                if call.args and getattr(call.args[0], "value", None) in HELPER_READS:
                    continue
                return "the subsystem helper"
            words = {item.value for arg in call.args if isinstance(arg, (ast.List, ast.Tuple)) for item in arg.elts
                     if isinstance(item, ast.Constant)}
            if words & FOR_EVERYBODY and any(str(word).endswith("systemctl") for word in words):
                return "systemctl " + sorted(words & FOR_EVERYBODY)[0]
            owner, _, method = name.rpartition(".")
            if place[0] == facade_class and owner in owners:
                todo.append((owners[owner], method))
            else:
                todo.append((place[0], name.removeprefix("self.")))
    return None


def check_module(name, source):
    """One decision point, no forgotten caller, and identifiers made by Root1."""
    problems, tree = [], ast.parse(source)
    for call in calls(tree):
        if dotted(call.func).endswith("CheckAuthorization"):
            problems.append(f"{name}:{call.lineno}: asks polkit itself; use service.require(sender, RULE)")
        if any(word.arg == "session_agent" and getattr(word.value, "value", None) is True for word in call.keywords):
            problems.append(f"{name}:{call.lineno}: session_agent=True; use service.require(sender, RULE)")
    for function in [item for item in ast.walk(tree) if isinstance(item, ast.FunctionDef)]:
        for node in ast.walk(function):
            if not (isinstance(node, ast.Assign) and isinstance(node.value, ast.Call)
                    and dotted(node.value.func).split(".")[-1] == "Subject" and isinstance(node.targets[0], ast.Name)):
                continue
            passed = {arg.id for call in calls(function) for arg in (*call.args, *[w.value for w in call.keywords])
                      if isinstance(arg, ast.Name)}
            if node.targets[0].id not in passed:
                problems.append(f"{name}:{node.lineno}: {function.name}() reads who is calling and never checks it")
    for cls in [item for item in ast.walk(tree) if isinstance(item, ast.ClassDef) and item.name.endswith("Store")]:
        for create in [item for item in functions(cls) if item.name == "create"]:
            problems += [f"{name}:{create.lineno}: {cls.name}.create takes an identifier; {why}"
                         for why in identifier_from_caller(create)]
    return problems


def identifier_from_caller(create):
    """How a store's create() could take the new record's identifier from its argument."""
    arguments = [arg.arg for arg in (*create.args.args, *create.args.kwonlyargs)]
    if create.args.kwarg:
        arguments.append(create.args.kwarg.arg)
    for argument in arguments:
        if argument in ("id", "identifier") or argument.endswith("_id") and not argument.startswith("related_"):
            yield f"argument {argument} (write a separate create_with_id)"
    for node in ast.walk(create):
        key = None
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in ("get", "pop") and node.args:
            owner, key = node.func.value, node.args[0]
        elif isinstance(node, ast.Subscript) and isinstance(node.ctx, ast.Load):
            owner, key = node.value, node.slice
        if key is not None and dotted(owner) in arguments and str(getattr(key, "value", "")).endswith("Id"):
            yield f"it reads {key.value} from {dotted(owner)}"
        if isinstance(node, ast.Dict):
            seen = False
            for item in node.keys:
                seen = seen or item is not None and str(getattr(item, "value", "")).endswith("Id")
                if item is None and seen:
                    yield "**fields after the identifier replaces it"
                    break


def check_owned(facade, modules, authorization):
    """An own-resource method reaches the owner check (auth.authorize, owner_identity.owns), or an
    administrator's rule through service.require: in its own class, its record store or a function of its
    module. One that has no record to compare says in the table how it stays with the caller."""
    classes, scopes = {}, {}
    for source in modules.values():
        tree = ast.parse(source)
        for cls in [item for item in tree.body if isinstance(item, ast.ClassDef)]:
            classes[cls.name] = cls
            scopes[cls.name] = {item.name: item for item in functions(tree)}
    problems = []
    for cls, methods in facade_methods(ast.parse(facade)).items():
        owners = {dotted(node.targets[0]): dotted(node.value.func) for node in ast.walk(cls)
                  if isinstance(node, ast.Assign) and isinstance(node.value, ast.Call)}
        for method in methods:
            rule = authorization.TABLE.get(method.name)
            if rule is None or rule.access != authorization.OWN_RESOURCE or rule.reason:
                continue
            targets = [(owners[owner], call.func.attr) for call in calls(method) if isinstance(call.func, ast.Attribute)
                       and (owner := dotted(call.func.value)) in owners]
            if not targets or not any(reaches_check(authorization, classes, scopes, name, start) for name, start in targets):
                problems.append(f"{method.name}: own-resource, but its code never compares the record's owner")
    return problems


def reaches_check(authorization, classes, scopes, class_name, start):
    todo, seen = [(class_name, start)], set()
    while todo:
        place = todo.pop()
        cls = classes.get(place[0])
        if place in seen or cls is None:
            continue
        seen.add(place)
        own = {item.name: item for item in functions(cls)}
        node = own.get(place[1]) or scopes[place[0]].get(place[1])
        if node is None:
            continue
        # The stores its constructor makes: "self.store = store or JobStore()".
        stores = [dotted(call.func) for call in calls(own["__init__"])] if "__init__" in own else []
        for call in calls(node):
            name = dotted(call.func)
            if name.split(".")[-1] in OWNER_CHECKS or name.endswith("service.require") and asks_administrator(call, authorization):
                return True
            if name.startswith("self.store."):
                todo += [(store, name[11:]) for store in stores if store.endswith("Store")]
            else:
                todo.append((place[0], name.removeprefix("self.")))
    return False


def asks_administrator(call, authorization):
    """service.require(sender, RULE) answers for a record only with an administrator's RULE: the
    others say who is calling, not whose the record is."""
    rule = getattr(authorization, dotted(call.args[1]).split(".")[-1], None) if len(call.args) > 1 else None
    return isinstance(rule, authorization.Rule) and rule.access in (authorization.ADMINISTRATOR, authorization.ONE_TIME)


# Calls that can wait: a program, or the network.
WAITS = {"run_command", "run_helper", "urlopen", "run", "Popen", "check_output", "check_call", "sleep", "communicate"}
# What a method on the main loop may start or signal, and its unit files. Type=exec: systemctl answers as soon as
# the program runs. A unit that waits for the network first would make systemctl wait too.
QUICK_UNITS = {
    "self.unit(record)": ("appmage-job@.service", "appmage-disk-job@.service"),
    "self.WORKER_TEMPLATE.format(job_id=record['jobId'])": ("appmage-download-worker@.service",),
}
QUICK_SECONDS = 15


def waits(call):
    """Whether this call starts a program or uses the network: subprocess.run, self.service.run_command,
    runner(...). "run" alone also names a module's own method, which is followed instead."""
    name = dotted(call.func)
    last = name.split(".")[-1]
    return last in WAITS - {"run"} or name in ("subprocess.run", "self.runner")


def not_brief(call, unit_text):
    """Why this wait is not a short word with systemd, or None. Signalling a unit, starting one without waiting
    for it, or starting one of QUICK_UNITS is short; anything else has no place on the main loop."""
    command = call.args[0].elts if call.args and isinstance(call.args[0], ast.List) else []
    words = [item.value if isinstance(item, ast.Constant) else dotted(item) for item in command]
    if words[:1] not in (["systemctl"], ["SYSTEMCTL"]) or len(words) < 3:
        return "runs a program other than systemctl"
    limit = next((word.value.value for word in call.keywords if word.arg == "timeout" and isinstance(word.value, ast.Constant)), None)
    if limit is None or limit > QUICK_SECONDS:
        return f"without timeout={QUICK_SECONDS} or less"
    if words[1] in ("kill", "show") or (words[1] == "start" and "--no-block" in words):
        return None
    if words[1] != "start":
        return f"systemctl {words[1]} waits for systemd's work"
    units = QUICK_UNITS.get(ast.unparse(command[-1]))
    if units is None:
        return "starts a unit that is not in QUICK_UNITS, without --no-block"
    slow = [unit for unit in units if "Type=exec" not in unit_text(unit) or "network-online" in unit_text(unit)]
    return f"starting {slow[0]} can take long" if slow else None


def in_place(node):
    """The calls a function makes itself, without what it hands to a thread of its own."""
    found, todo = [], [node]
    while todo:
        item = todo.pop(0)
        if isinstance(item, ast.Call):
            found.append(item)
            if dotted(item.func).split(".")[-1] in ("spawn", "Thread"):
                continue
        todo += ast.iter_child_nodes(item)
    return found


def reaches_wait(modules, facade_class):
    """{exported method: [(where it waits, the call)]}, followed through the modules by name."""
    trees = {pathlib.Path(name).stem: ast.parse(source) for name, source in modules.items()}
    top, methods, home = {}, {}, {}
    for module, tree in trees.items():
        for node in tree.body:
            if isinstance(node, ast.FunctionDef):
                top[(module, node.name)] = node
            elif isinstance(node, ast.ClassDef):
                home.setdefault(node.name, module)
                for item in functions(node):
                    methods[(node.name, item.name)] = item
    # "from x import f as g" and "from . import x": what a name in a module stands for.
    names = {module: {alias.asname or alias.name: ((node.module or "").split(".")[-1], alias.name)
                      for node in ast.walk(tree) if isinstance(node, ast.ImportFrom) for alias in node.names}
             for module, tree in trees.items()}
    owners = {dotted(node.targets[0]).removeprefix("self."): dotted(node.value.func).split(".")[-1]
              for node in ast.walk(facade_class) if isinstance(node, ast.Assign) and isinstance(node.value, ast.Call)}

    def targets(module, cls, call):
        parts = dotted(call.func).split(".")
        if parts[0] == "self" and cls is None:  # the facade itself
            return [(home.get(owners[parts[1]]), owners[parts[1]], parts[2])] if len(parts) == 3 and parts[1] in owners else []
        if parts[0] == "self":
            if len(parts) == 2:
                return [(module, cls, parts[1])]
            if parts[1] == "service" and len(parts) >= 4 and parts[2] in owners:
                return [(home.get(owners[parts[2]]), owners[parts[2]], parts[3])]
            # A store or a helper object of the same module.
            return [(module, name, parts[-1]) for (name, item) in methods if item == parts[-1] and home.get(name) == module]
        where, name = names.get(module, {}).get(parts[0], (module, parts[0]))
        if len(parts) == 1:
            return [(where, None, name)]
        return [(name if name in trees else where, None, parts[-1]), (home.get(name), name, parts[-1])]

    def follow(module, cls, node, seen, waiting):
        for call in in_place(node):
            if waits(call):
                waiting.append((f"{module}.{node.name}", call))
            for place in targets(module, cls, call):
                found = methods.get(place[1:]) if place[1] else top.get((place[0], place[2]))
                if found is None or place in seen:
                    continue
                seen.add(place)
                follow(place[0], place[1], found, seen, waiting)
        return waiting

    return {method.name: waiting for method in facade_methods_of(facade_class)
            if (waiting := follow("facade", None, method, set(), []))}


def facade_methods_of(cls):
    return [method for methods in facade_methods(ast.Module([cls], [])).values() for method in methods]


def unit_file(name):
    return (ROOT / "mkosi.extra/usr/lib/systemd/system" / name).read_text()


def check_lanes(facade, modules, authorization, unit_text=unit_file):
    """Root1 never waits on its main loop: a method that starts a program or uses the network has a lane
    (lanes.py), answers from its own worker (async_callbacks), or says in BRIEF why it is short. A reason alone
    isn't believed: every wait of a BRIEF method is a short word with systemd (not_brief)."""
    problems = []
    lanes, brief = authorization.LANES, authorization.BRIEF
    for cls in facade_methods(ast.parse(facade)):
        found = reaches_wait(modules, cls)
        own_worker = {method.name for method in facade_methods_of(cls) for mark in method.decorator_list
                      if any(word.arg == "async_callbacks" for word in getattr(mark, "keywords", []))}
        problems += [f"{name}: waits for a program or the network ({waiting[0][0]}) on Root1's main loop: give it a lane "
                     "(authorization.LANES)" for name, waiting in sorted(found.items())
                     if name not in lanes and name not in brief and name not in own_worker]
        problems += [f"{name}: a lane and a reason to stay on the main loop" for name in sorted(set(lanes) & set(brief))]
        problems += [f"{name}: {what}, but not a Root1 method" for what, entries in
                     (("in LANES", lanes), ("in BRIEF", brief), ("in SHARED", authorization.SHARED))
                     for name in sorted(set(entries) - {method.name for method in facade_methods_of(cls)})]
        problems += [f"{name}: in BRIEF without a reason" for name, reason in sorted(brief.items()) if not reason]
        problems += [f"{name}: in BRIEF, but {where} {why}: give it a lane (authorization.LANES)" for name in sorted(brief)
                     for where, call in found.get(name, ()) if (why := not_brief(call, unit_text))]
        problems += [f"{name}: in BRIEF, but it waits for nothing; remove the entry" for name in sorted(brief)
                     if name not in found and any(name == method.name for method in facade_methods_of(cls))]
    return problems


# Methods whose rule is about the caller's own things, but whose code then asks for an administrator. The session
# agent keeps its administrator window for them.
THEN_AN_ADMINISTRATOR = {
    "AndroidBox": "only its lease is for everyone (android_lease)",
    "InteractionRespond": "a question about a blocked file names an administrator; there is no other kind yet",
    "SecurityScanRestore": "scan_restore requires STORAGE_ADMIN",
    "SecurityEventDelete": "what the scanner blocked is an administrator's to decide",
    "SecurityEventRelease": "what the scanner blocked is an administrator's to decide",
}


def check_agent_verbs(source, facade, authorization, exceptions=THEN_AN_ADMINISTRATOR):
    """The session agent lets a verb through without the administrator window exactly when Root1's rule for its
    method is not an administrator's. Otherwise a person can't use what is theirs. It reads each answer as one text."""
    answers = {method.name: word.value.value for method in ast.walk(ast.parse(facade)) if isinstance(method, ast.FunctionDef)
               for call in method.decorator_list if isinstance(call, ast.Call)
               for word in call.keywords if word.arg == "out_signature"}
    def body(name):
        text = source[source.index(f"fn {name}("):]
        return re.sub(r"//.*", "", text[:text.index("\n}\n")])
    first = set(re.findall(r'"([a-z0-9-]+)"', body("is_user_first_operation")))
    problems, seen = [], set()
    for arm in re.split(r'\n        (?=")', body("call_root"))[1:]:
        method = re.search(r'ROOT_IFACE,\s*"(\w+)"', arm)
        if method is None:
            continue
        if answers.get(method[1]) != "s":
            problems.append(f"{method[1]}: answers {answers.get(method[1])!r}, but the session agent reads one text (call_root)")
        rule = authorization.TABLE[method[1]]
        if rule.decide:
            continue  # it depends on what is asked; the agent's own tests cover both ways
        seen.add(method[1])
        window = rule.access in (authorization.ADMINISTRATOR, authorization.ONE_TIME) or method[1] in exceptions
        for verb in re.findall(r'"([a-z0-9-]+)"', re.split(r"\bif\b|=>", arm)[0]):
            if (verb in first) == window:
                problems.append(f"{verb}: the session agent {'needs no' if window else 'wants the'} administrator window, but "
                                f"{method[1]} is {'an administrator' if window else 'the person'}'s in Root1 (is_user_first_operation)")
    if not seen:
        problems.append("the session agent's verbs were not found")
    problems += [f"THEN_AN_ADMINISTRATOR has {name}, which the session agent doesn't call or Root1's table gives to an administrator itself"
                 for name in exceptions if name not in seen or authorization.TABLE[name].access in (authorization.ADMINISTRATOR, authorization.ONE_TIME)]
    return problems


def check_open_actions(policies, authorization):
    """A polkit action that anyone gets without a password, in any session, is listed with its reason."""
    found = set()
    for text in policies:
        for action, body in re.findall(r'<action id="(org\.appmage\.[^"]+)">(.*?)</action>', text, re.S):
            if re.search(r"<allow_(?:any|inactive)>\s*yes\s*<", body):
                found.add(action)
    listed = authorization.OPEN_ACTIONS
    return [f"{action}: polkit lets anyone do this without a password; list it in authorization.OPEN_ACTIONS with the "
            "reason, or ask an administrator" for action in sorted(found - set(listed))] \
        + [f"{action}: in OPEN_ACTIONS, but its policy asks" for action in sorted(set(listed) - found)] \
        + [f"{action}: in OPEN_ACTIONS without a reason" for action, reason in sorted(listed.items()) if not reason]


def check_tools(name, source):
    """A storage tool (worker_handlers.py: _run, _restic) says whose rights it has. Root only with a reason, and
    in the worker itself, without a place, only where no folder of a person is touched."""
    problems = []
    for call in calls(ast.parse(source)):
        if dotted(call.func) not in ("_run", "_restic", "_start"):
            continue
        words = {word.arg: word.value for word in call.keywords}
        if "as_uid" not in words:
            problems.append(f"{name}:{call.lineno}: a storage tool without as_uid=; whose files does it touch?")
        elif getattr(words["as_uid"], "value", None) == 0 and "reason" not in words:
            problems.append(f"{name}:{call.lineno}: a storage tool as root without reason=")
        elif getattr(words["as_uid"], "value", None) != 0 and "place" not in words:
            problems.append(f"{name}:{call.lineno}: a storage tool without place=; what can it reach?")
    return problems


def check_retired():
    """No program, test or tool may name the retired requests; documents may tell their history."""
    found = subprocess.run(["git", "-C", str(ROOT), "grep", "-lE", "|".join(RETIRED), "--", ":!project", ":!*.md"],
                           text=True, capture_output=True, check=False)
    if found.returncode not in (0, 1):
        return ["git grep failed: " + found.stderr.strip()]
    return [f"{path}: names a retired request" for path in found.stdout.split()]


def check_repository():
    authorization = load_table()
    facade = (ROOT / FACADE).read_text()
    modules = {str(path.relative_to(ROOT / LIB)): path.read_text()
               for package in PACKAGES for path in sorted((ROOT / LIB / package).glob("*.py"))}
    problems = check_table(facade, authorization) + check_table_source((ROOT / TABLE).read_text())
    problems += check_polkit((ROOT / RULES).read_text(), authorization)
    problems += check_defaults("".join(path.read_text() for path in sorted((ROOT / POLICIES).glob("*.policy"))), authorization)
    problems += check_reach(facade, modules, authorization)
    for name, source in {**modules, "appmage-dbus-server.py": facade}.items():
        if not name.endswith("/authorization.py"):
            problems += check_module(name, source)
        if name.startswith("appmage_storage_server/"):
            problems += check_tools(name, source)
    problems += check_lanes(facade, modules, authorization)
    problems += check_agent_verbs((ROOT / AGENT).read_text(), facade, authorization)
    problems += check_open_actions([path.read_text() for path in sorted((ROOT / POLICIES).glob("*.policy"))], authorization)
    return problems + check_owned(facade, modules, authorization) + check_retired()


def main():
    problems = check_repository()
    for problem in problems:
        sys.stderr.write(f"root1 authorization: {problem}\n")
    if problems:
        sys.stderr.write("Rule: project/docs/architecture/specs/privilege-elevation-and-root-execution.md, "
                         "\"Root1's authorization table\".\n")
        return 1
    sys.stdout.write(f"root1 authorization: {len(load_table().TABLE)} methods, each with one class checked by root.\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
