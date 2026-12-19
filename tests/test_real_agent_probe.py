import ast
import json
import pathlib
import unittest

class AgentProbeTests(unittest.TestCase):
    def observations(self, events):
        source = pathlib.Path(__file__).parents[1] / 'scripts/test/real-agent-discovery.py'
        tree = ast.parse(source.read_text())
        function = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'discovery_observations')
        scope = {'json': json}
        exec(compile(ast.Module(body=[function], type_ignores=[]), str(source), 'exec'), scope)
        return scope['discovery_observations'](events)

    def test_proposals_claims_and_denied_results_are_not_completed_discovery(self):
        call = {'type': 'tool_use', 'id': 'window', 'name': 'Bash', 'input': {'command': "os-cfg rpc call DesktopWindowRpc.listWindows '{}'"}}
        events = [{'message': {'content': [call]}}, {'message': {'content': [{'type': 'tool_result', 'tool_use_id': 'window', 'is_error': True, 'content': '[]'}]}}, {'type': 'result', 'result': 'I listed the windows'}]
        self.assertEqual(self.observations(events), {'systemFacts': False, 'canonicalGuide': False, 'liveApplications': False})

    def test_positive_read_only_results_include_empty_window_inventory(self):
        facts = {'identity': {'appMageOS': True}, 'observed': {'root': {'profile': 'writable-development'}}}
        events = []
        for identity, name, data, content in [
            ('facts', 'Bash', {'command': 'os-cfg system facts --json'}, json.dumps(facts)),
            ('guide', 'Read', {'file_path': '/usr/share/doc/appmage/ai-agent/README.md'}, '# AppMageOS guide'),
            ('windows', 'Bash', {'command': "os-cfg rpc call DesktopWindowRpc.listWindows '{}'"}, '[]')
        ]:
            events += [{'message': {'content': [{'type': 'tool_use', 'id': identity, 'name': name, 'input': data}]}},
                       {'message': {'content': [{'type': 'tool_result', 'tool_use_id': identity, 'content': [{'type': 'text', 'text': content}]}]}}]
        self.assertTrue(all(self.observations(events).values()))
        events[-1]['message']['content'][0]['content'] = 'not JSON'
        self.assertFalse(self.observations(events)['liveApplications'])

    def test_allowlist_admits_window_observation_but_not_arbitrary_rpc_or_ui(self):
        source = pathlib.Path(__file__).parents[1] / 'scripts/test/real-agent-discovery.py'
        tree = ast.parse(source.read_text())
        declaration = next(node for node in tree.body if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == 'READ_ONLY_TOOLS' for target in node.targets))
        rules = ast.literal_eval(declaration.value)
        self.assertIn('Bash(os-cfg rpc call DesktopWindowRpc.listWindows *)', rules)
        for broad in ['Bash', 'Bash(*)', 'Bash(os-cfg *)', 'Bash(os-cfg rpc *)', 'Bash(os-cfg ui *)']:
            self.assertNotIn(broad, rules)

    def test_structured_stdout_and_cli_guides_are_valid_not_forced_file_reads(self):
        events = [
            {'message': {'content': [{'type': 'tool_use', 'id': 'guide', 'name': 'Bash', 'input': {'command': 'os-cfg docs show agent.desktop --json | head -c 4000'}}]}},
            {'message': {'content': [{'type': 'tool_result', 'tool_use_id': 'guide', 'content': '{"topic": "partial guide excerpt'}]}},
            {'message': {'content': [{'type': 'tool_use', 'id': 'surfaces', 'name': 'Bash', 'input': {'command': 'os-cfg ui surfaces --json'}}]}},
            {'message': {'content': [{'type': 'tool_result', 'tool_use_id': 'surfaces', 'content': 'Full output saved; preview follows'}]}, 'tool_use_result': {'stdout': '[]', 'stderr': ''}}
        ]
        observed = self.observations(events)
        self.assertTrue(observed['canonicalGuide'])
        self.assertTrue(observed['liveApplications'])

    def test_vendor_message_variants(self):
        source = pathlib.Path(__file__).parents[1] / 'scripts/test/real-agent-discovery.py'
        tree = ast.parse(source.read_text())
        function = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'tool_calls')
        scope = {}
        exec(compile(ast.Module(body=[function], type_ignores=[]), str(source), 'exec'), scope)
        events = [{'message': 'status'}, {'message': None}, {'message': {'content': 'text'}},
                  {'message': {'content': [{'type': 'text', 'text': 'hello'}, {'type': 'tool_use', 'name': 'Bash', 'input': {'command': 'os-cfg docs list'}}]}}]
        self.assertEqual(scope['tool_calls'](events), [{'tool': 'Bash', 'command': 'os-cfg docs list', 'path': None}])
