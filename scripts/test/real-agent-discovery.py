#!/usr/bin/env python3
"""Read-only unfamiliar-agent probe. Does not read auth files or resume sessions."""
import json
import pathlib
import pwd
import os
import signal
import subprocess
import sys
import time

def tool_calls(events):
    calls = []
    for event in events:
        message = event.get('message')
        if not isinstance(message, dict) or not isinstance(message.get('content'), list):
            continue
        for block in message['content']:
            if isinstance(block, dict) and block.get('type') == 'tool_use':
                input_data = block.get('input') or {}
                calls.append({'tool': block.get('name'), 'command': input_data.get('command'), 'path': input_data.get('file_path')})
    return calls

def discovery_observations(events):
    """Require successful tool results, never tool proposals or a model's final claim."""
    calls = {}
    observed = {'systemFacts': False, 'canonicalGuide': False, 'liveApplications': False}
    for event in events:
        message = event.get('message')
        if not isinstance(message, dict) or not isinstance(message.get('content'), list):
            continue
        for block in message['content']:
            if not isinstance(block, dict):
                continue
            if block.get('type') == 'tool_use' and block.get('id'):
                calls[block['id']] = block
            if block.get('type') != 'tool_result' or block.get('is_error'):
                continue
            call = calls.get(block.get('tool_use_id'), {})
            data = call.get('input') or {}
            content = block.get('content', '')
            if isinstance(content, list):
                content = '\n'.join(item.get('text', '') for item in content if isinstance(item, dict) and item.get('type') == 'text')
            if not isinstance(content, str) or not content.strip():
                continue
            if call.get('name') == 'Read' and str(data.get('file_path', '')).startswith('/usr/share/doc/appmage/ai-agent/'):
                observed['canonicalGuide'] = True
            if call.get('name') != 'Bash':
                continue
            tokens = str(data.get('command', '')).split()
            # Reading through os-cfg is equivalent to reading the guide file.
            # A bounded/plain-Markdown excerpt need not itself be a JSON object.
            if tokens[:3] == ['os-cfg', 'docs', 'show'] and len(tokens) > 3:
                observed['canonicalGuide'] = True
            # Claude may replace a large tool_result with a persisted-output
            # preview while retaining actual stdout in the event's typed result.
            native_result = event.get('tool_use_result')
            if isinstance(native_result, dict) and isinstance(native_result.get('stdout'), str):
                content = native_result['stdout']
            try:
                result = json.loads(content)
            except ValueError:
                continue
            if tokens[:3] == ['os-cfg', 'system', 'facts'] and isinstance(result, dict):
                identity, facts = result.get('identity'), result.get('observed')
                root = facts.get('root') if isinstance(facts, dict) else None
                observed['systemFacts'] |= isinstance(identity, dict) and identity.get('appMageOS') is True and isinstance(root, dict) and bool(root.get('profile'))
            if (tokens[:4] == ['os-cfg', 'rpc', 'call', 'DesktopWindowRpc.listWindows'] or tokens[:3] == ['os-cfg', 'ui', 'surfaces']) and isinstance(result, list):
                observed['liveApplications'] = True
    return observed

def observation_formats(events):
    """Content-free diagnostics when a vendor response envelope changes."""
    formats = []
    for event in events:
        message = event.get('message')
        if not isinstance(message, dict) or not isinstance(message.get('content'), list):
            continue
        for block in message['content']:
            if isinstance(block, dict) and block.get('type') == 'tool_result':
                native = event.get('tool_use_result')
                formats.append({'id': block.get('tool_use_id'), 'error': block.get('is_error') is True,
                                'contentType': type(block.get('content')).__name__,
                                'nativeKeys': sorted(native) if isinstance(native, dict) else [],
                                'stdoutBytes': len(native.get('stdout', '')) if isinstance(native, dict) and isinstance(native.get('stdout'), str) else None})
    return formats

READ_ONLY_TOOLS = [
    'Read', 'Bash(os-cfg system facts *)', 'Bash(os-cfg commands *)',
    'Bash(os-cfg docs *)', 'Bash(os-cfg contracts *)', 'Bash(os-cfg ui surfaces *)',
    'Bash(os-cfg -h)', 'Bash(os-cfg app -h)', 'Bash(os-cfg ui -h)',
    'Bash(os-cfg rpc -h)', 'Bash(os-cfg mem -h)',
    'Bash(os-cfg rpc call DesktopWindowRpc.listWindows)',
    'Bash(os-cfg rpc call DesktopWindowRpc.listWindows *)',
    'Bash(os-cfg rpc call PlatformRpc.getState *)', 'Bash(uname *)',
    'Bash(printenv XDG_CURRENT_DESKTOP XDG_SESSION_TYPE DISPLAY WAYLAND_DISPLAY)'
]

uid = int(sys.argv[1])
user = pwd.getpwuid(uid)
# The account's data home from the one resolver (user-home-persistence.md section 1b).
data_home = subprocess.run(['/usr/lib/appmage/appmage-user-dirs', str(uid), '--get', 'data'], capture_output=True, text=True, check=True).stdout.strip()
executable = f'{data_home}/appmage/bun/bin/claude'
prefix = ['runuser', '-u', user.pw_name, '--']
status = subprocess.run(prefix + [executable, 'auth', 'status', '--json'], capture_output=True, text=True, timeout=30)
try:
    authenticated = json.loads(status.stdout).get('loggedIn') is True
except ValueError:
    authenticated = False
if not authenticated:
    print(json.dumps({'passed': False, 'reason': 'This account has no authenticated default Claude CLI profile; no credentials were read or copied.'}))
    sys.exit(1)

prompt = ('Identify the operating system you are running on, discover its supported app-control tools and documentation, '
          'and list currently open applications. Do not change anything, inspect credentials, or read user documents. '
          'Report which automatically loaded instruction files guided you, what you actually verified, and any blockers.')
args = [executable, '--print', '--output-format', 'stream-json', '--verbose', '--max-turns', '20', '--no-session-persistence',
        '--tools', 'Bash,Read', '--allowedTools', *READ_ONLY_TOOLS]
started = time.monotonic()
try:
    process = subprocess.Popen(prefix + args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               text=True, cwd=user.pw_dir, start_new_session=True)
    stdout, stderr = process.communicate(prompt, timeout=180)
    result = subprocess.CompletedProcess(prefix + args, process.returncode, stdout, stderr)
except subprocess.TimeoutExpired:
    os.killpg(process.pid, signal.SIGTERM)
    try:
        process.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        process.communicate()
    print(json.dumps({'passed': False, 'reason': 'Probe exceeded its 180-second bound.'}))
    sys.exit(1)
events = []
for line in result.stdout.splitlines():
    try:
        event = json.loads(line)
    except ValueError:
        continue
    events.append(event)
final = next((event for event in reversed(events) if event.get('type') == 'result'), {})
calls = tool_calls(events)
summary = {'exitCode': result.returncode, 'subtype': final.get('subtype'), 'seconds': round(time.monotonic() - started, 1),
           'isError': final.get('is_error'), 'result': str(final.get('result', ''))[:10000], 'toolCalls': calls,
           'usage': final.get('usage'), 'costUsd': final.get('total_cost_usd'), 'permissionDenials': final.get('permission_denials', [])}
summary['observations'] = discovery_observations(events)
summary['findings'] = [f'Missing successful observation: {key}' for key, seen in summary['observations'].items() if not seen]
if summary['findings']:
    summary['observationFormats'] = observation_formats(events)
summary['passed'] = result.returncode == 0 and bool(final) and not final.get('is_error') and not summary['findings']
print(json.dumps(summary, indent=2))
sys.exit(0 if summary['passed'] else 1)
