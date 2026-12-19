import json,pathlib,sys,tempfile,threading,unittest
from types import SimpleNamespace
ROOT=pathlib.Path(__file__).resolve().parents[2];sys.path.insert(0,str(ROOT/"mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # unit tests have no homed
from appmage_dbus_server.interactions import InteractionStore, InteractionOperations

class InteractionTests(unittest.TestCase):
    def test_typed_request_resolves_once_with_allowlisted_action(self):
        with tempfile.TemporaryDirectory() as root:
            store=InteractionStore(root);request=store.create(origin="security",owner_uid=1000,severity="critical",message_token="appmage.security.detection",actions=["quarantine","keep-blocked"],required_authority="administrator")
            result=store.resolve(request["requestId"],1,"quarantine",1000)
            self.assertEqual("resolved",result["state"]);self.assertEqual(2,result["generation"])
            self.assertEqual([],store.list(1000))
            with self.assertRaises(Exception):store.resolve(request["requestId"],1,"keep-blocked",1000)
    def test_rejects_arbitrary_actions_and_message_content(self):
        with tempfile.TemporaryDirectory() as root:
            store=InteractionStore(root)
            with self.assertRaises(ValueError):store.create(origin="security",owner_uid=1000,severity="critical",message_token="<script>",actions=["run-shell"])

class InteractionResponseTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.store=InteractionStore(self.temp.name)
        self.request=self.store.create(origin="security",owner_uid=1000,severity="critical",message_token="appmage.security.detection",actions=["delete","keep-blocked"],required_authority="administrator")
        self.effects=[];self.events=[];self.approvals=[]
        self.service=SimpleNamespace(sender_uid=lambda sender:int(sender),authorize=self.authorize,security=SimpleNamespace(apply_interaction=self.apply),InteractionChanged=self.events.append)
        self.operations=InteractionOperations(self.service,self.store)
    def authorize(self,sender,policy,**kwargs):self.approvals.append((sender,policy,kwargs))
    def apply(self,record,action,uid):
        self.assertEqual("pending",self.store.get(record["requestId"])["state"])
        self.effects.append((record["requestId"],action,uid))
    def respond(self,generation=1,action="delete",sender=1000):
        return self.operations.respond(self.request["requestId"],generation,action,sender)
    def test_stale_generation_has_no_effect(self):
        with self.assertRaises(Exception):self.respond(generation=2)
        self.assertEqual([],self.effects);self.assertEqual([],self.events)
        self.assertEqual("pending",self.store.get(self.request["requestId"])["state"])
    def test_disallowed_action_has_no_effect(self):
        with self.assertRaises(Exception):self.respond(action="ignore-once")
        self.assertEqual([],self.effects);self.assertEqual([],self.events)
    def test_wrong_owner_has_no_authorization_or_effect(self):
        with self.assertRaises(Exception):self.respond(sender=1001)
        self.assertEqual([],self.approvals);self.assertEqual([],self.effects)
    def test_denied_authorization_has_no_effect(self):
        def denied(*args,**kwargs):raise PermissionError("denied")
        self.service.authorize=denied
        with self.assertRaises(PermissionError):self.respond()
        self.assertEqual([],self.effects);self.assertEqual([],self.events)
    def test_success_resolves_once_and_replay_has_no_effect(self):
        result=json.loads(self.respond())
        self.assertEqual("resolved",result["state"]);self.assertEqual(2,result["generation"])
        self.assertEqual([(self.request["requestId"],"delete",1000)],self.effects)
        self.assertEqual(1,len(self.events));self.assertEqual("org.appmage.storage.manage",self.approvals[0][1])
        self.assertEqual({"session_agent":True},self.approvals[0][2])
        with self.assertRaises(Exception):self.respond()
        self.assertEqual(1,len(self.effects));self.assertEqual(1,len(self.events))
    def test_effect_failure_leaves_pending_without_success_event(self):
        def failed(*args):raise OSError("effect failed")
        self.service.security.apply_interaction=failed
        with self.assertRaises(OSError):self.respond()
        self.assertEqual("pending",self.store.get(self.request["requestId"])["state"])
        self.assertEqual([],self.events)
        self.service.security.apply_interaction=self.apply
        self.assertEqual("resolved",json.loads(self.respond())["state"])
    def test_recheck_after_authorization_changed_generation(self):
        def authorize(*args,**kwargs):self.store.resolve(self.request["requestId"],1,"keep-blocked",1000)
        self.service.authorize=authorize
        with self.assertRaises(Exception):self.respond()
        self.assertEqual([],self.effects);self.assertEqual([],self.events)
    def test_recheck_owner_and_authority_after_authorization(self):
        for field,value in (("ownerUid",1001),("requiredAuthority","user")):
            with self.subTest(field=field):
                def authorize(*args,**kwargs):
                    record=self.store.get(self.request["requestId"]);record[field]=value;self.store.write(record)
                self.service.authorize=authorize
                with self.assertRaises(Exception):self.respond()
                self.assertEqual([],self.effects);self.assertEqual([],self.events)
                record=self.store.get(self.request["requestId"]);record.update(ownerUid=1000,requiredAuthority="administrator");self.store.write(record)
    def test_concurrent_responses_execute_exactly_one_effect(self):
        barrier=threading.Barrier(2);errors=[];results=[]
        self.service.authorize=lambda *args,**kwargs:barrier.wait(timeout=5)
        def run():
            try:results.append(self.respond())
            except Exception as error:errors.append(error)
        workers=[threading.Thread(target=run) for _ in range(2)]
        for worker in workers:worker.start()
        for worker in workers:worker.join(timeout=10)
        self.assertTrue(all(not worker.is_alive() for worker in workers))
        self.assertEqual(1,len(results));self.assertEqual(1,len(errors))
        self.assertEqual(1,len(self.effects));self.assertEqual(1,len(self.events))

if __name__=="__main__":unittest.main()
