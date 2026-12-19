"""Controller for the approved WebKit Spot campaign. No guest cloud identity."""
import base64
from datetime import datetime
import hashlib
import io
import json
import logging
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen
import uuid

# One reviewed optimized candidate on the existing stopped builder.
BUILD_SECONDS = 12000
ARCHIVE_SECONDS = 1800
REMAINING = BUILD_SECONDS
SOUP = 'libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst'
RICE = 'appmage-librice-0.4.3-3-x86_64.pkg.tar.zst'
PROJECT = 'appmage'
ZONE = 'us-central1-a'
BUCKET = 'appmage-webkit-315582913888'
PROJECT_NUMBER = BUCKET.rsplit('-', 1)[1]
VM = 'appmage-webkit-builder'
ROOT = Path('.runtime/webkit')
ZONE_API = f'https://compute.googleapis.com/compute/v1/projects/{PROJECT}/zones/{ZONE}'
STORAGE = 'https://storage.googleapis.com/storage/v1/b'
PKG = 'webkitgtk-6.0-2.54.5-1.1-x86_64.pkg.tar.zst'
log = logging.getLogger('webkit')

MAINTENANCE = ("inspect-root", "clean-root")

def cleanup_script():
    report = (ROOT/"fe5c8b20729f"/"build.log").read_text()
    inventory = re.findall(r"^sha256:([a-f0-9]{64}) <none>:<none> ", report, re.M)
    known = set()
    for log_file in ROOT.glob("*/build.log"):
        known.update(re.findall(r"^ ---> ([a-f0-9]{12})$", log_file.read_text(errors="replace"), re.M))
    ids = ["sha256:"+value for value in inventory if value[:12] in known
           and sum(other.startswith(value[:12]) for other in inventory) == 1]
    if not ids:
        raise RuntimeError("No inspected obsolete builder layers")
    return ("python3 - "+" ".join(ids)+" <<'CLEAN_ROOT'\n"
            + Path("scripts/just/webkit-root-clean.py").read_text()+"\nCLEAN_ROOT")

def deadline(mode):
    if mode == 'wind-up':
        return ARCHIVE_SECONDS
    return 600 if mode in MAINTENANCE else BUILD_SECONDS

def cost(rate):
    limit = 0.25 if REMAINING == ARCHIVE_SECONDS else 1.84
    if not 0 < rate * REMAINING / 3600 < limit:
        raise ValueError('Refusing compute quote outside the approved budget')
    return rate * REMAINING / 3600

def price():
    with urlopen('https://cloud.google.com/spot-vms/pricing', timeout=120) as r:
        page = r.read().decode()
    before, row = page.split('<p>n2d-highmem-16</p>', 1)
    if 'Iowa (us-central1)' not in before[-150000:]:
        raise ValueError('Cannot verify Iowa table')
    rate = float(re.search(r'\$([.0-9]+) / 1 hour', row.split('</tr>', 1)[0])[1])
    log.info('Iowa Spot USD %.6f/hour, %d-second compute USD %.4f', rate, REMAINING, cost(rate))
    return rate

def plan(job, script, upload, size):
    labels = {'appmage-managed':'true', 'appmage-job':job, 'appmage-kind':'build',
              'appmage-env':'dev', 'appmage-owner':'cli-webkit', 'appmage-budget':'task-746',
              'appmage-expires':str(int(time.time()) + REMAINING), 'campaign':'webkit'}
    def disk(boot):
        params = dict(diskType=f'zones/{ZONE}/diskTypes/pd-balanced',
                      diskSizeGb=str(30 if boot else size), labels=labels,
                      diskName=VM + ('-boot' if boot else '-data'))
        if boot:
            params['sourceImage'] = 'projects/debian-cloud/global/images/debian-12-bookworm-v20261208'
        return dict(boot=boot, autoDelete=boot, initializeParams=params,
                    deviceName='webkit-boot' if boot else 'webkit-data', type='PERSISTENT')
    items = {'startup-script':script, 'upload':upload, 'block-project-ssh-keys':'TRUE',
             'enable-guest-attributes':'TRUE', 'webkit-job':job}
    return dict(name=VM, machineType=f'zones/{ZONE}/machineTypes/n2d-highmem-16',
                labels=labels, serviceAccounts=[], disks=[disk(True),disk(False)],
                networkInterfaces=[dict(network='global/networks/default',
                    accessConfigs=[dict(type='ONE_TO_ONE_NAT', name='External NAT')])],
                scheduling=dict(provisioningModel='SPOT', instanceTerminationAction='STOP',
                    automaticRestart=False, onHostMaintenance='TERMINATE', maxRunDuration=dict(seconds=str(REMAINING))),
                metadata=dict(items=[dict(key=k,value=v) for k,v in items.items()]))

def supervise(run, stop, listing):
    try:
        return run()
    finally:
        try:
            stop()
        finally:
            if listing() != 'TERMINATED':
                raise RuntimeError('ALERT: builder stop not verified')
            log.info('Verified TERMINATED by listing')

def cloud(*args):
    return subprocess.check_output(['gcloud', *args, '--quiet'], text=True, timeout=100).strip()

def request(url, data=None, method=None, session=False, missing=False):
    token = cloud('auth','print-access-token')
    headers = {'Authorization':'Bearer ' + token, 'Content-Type':'application/json'}
    req = Request(url, None if data is None else json.dumps(data).encode(), headers, method=method)
    try:
        with urlopen(req, timeout=90) as result:
            if session:
                location = result.headers['Location']
                if not location.startswith('https://storage.googleapis.com/'):
                    raise RuntimeError('Unexpected upload endpoint')
                return location
            return json.loads(result.read() or b'{}')
    except HTTPError as error:
        if missing and error.code == 404:
            return None
        info = json.loads(error.read() or b'{}').get('error', {})
        reason = (info.get('errors') or [{}])[0].get('reason')
        raise RuntimeError(f'Cloud API status {error.code}: {reason}') from None

def operation(path, body=None, method=None):
    result = request(ZONE_API + path, body, method)
    for _ in range(90):
        if result.get('status') == 'DONE':
            if 'error' in result:
                raise RuntimeError('Compute operation failed: ' + str([e['code'] for e in result['error']['errors']]))
            return
        time.sleep(3)
        result = request(ZONE_API + '/operations/' + result['name'])
    raise TimeoutError('Compute operation timed out')

def instance():
    vm = request(ZONE_API + '/instances/' + VM, missing=True)
    if vm:
        if vm.get('labels', {}).get('campaign') != 'webkit' or vm['labels'].get('appmage-owner') != 'cli-webkit':
            raise RuntimeError('Unowned builder')
        policy = vm['scheduling']
        archive = str(ARCHIVE_SECONDS)
        deadlines = ('13200', '21000', '9200', '21300', '21240', '9600', '600', '21600', str(REMAINING)) if vm.get('status') == 'TERMINATED' else (str(REMAINING), "600")
        if vm.get('status') == 'TERMINATED':
            deadlines += (str(BUILD_SECONDS), archive)
        elif REMAINING == ARCHIVE_SECONDS:
            deadlines = (archive,)
        else:
            deadlines += (archive,)
        if (vm.get('serviceAccounts') or policy.get('instanceTerminationAction') != 'STOP'
                or policy.get('provisioningModel') != 'SPOT' or policy.get('maxRunDuration',{}).get('seconds') not in deadlines
                or not vm['machineType'].endswith('/n2d-highmem-16')):
            raise RuntimeError('Unexpected builder settings')
    return vm

def listing():
    return cloud('compute','instances','list','--project='+PROJECT,
                 '--filter=name='+VM+' AND labels.campaign=webkit','--format=value(status)')

def state(job):
    attr = request(ZONE_API + '/instances/' + VM + '/getGuestAttributes?queryPath=appmage/state', missing=True)
    for item in (attr or {}).get('queryValue',{}).get('items',[]):
        if item['value'].startswith(job+':'):
            return item['value'].split(':',1)[1]
    return 'starting'

def ensure_bucket():
    bucket = request(STORAGE+'/'+BUCKET, missing=True)
    if not bucket:
        raise RuntimeError("Approved campaign bucket missing")
    if (str(bucket['projectNumber']) != PROJECT_NUMBER or bucket['location'].lower() != 'us-central1'
            or bucket['storageClass'] != 'STANDARD' or bucket['iamConfiguration']['publicAccessPrevention'] != 'enforced'
            or not bucket['iamConfiguration']['uniformBucketLevelAccess']['enabled']):
        raise RuntimeError('Unexpected bucket settings')

def recipe():
    with tempfile.TemporaryDirectory() as tmp:
        upstream = ROOT/'upstream-2.54.5-1'
        if not upstream.exists():
            url = 'https://gitlab.archlinux.org/archlinux/packaging/packages/webkitgtk-6.0/-/raw/2.54.5-1/PKGBUILD'
            with urlopen(url, timeout=45) as source:
                upstream.write_bytes(source.read())
        pkgbuild = Path(tmp)/'PKGBUILD'
        subprocess.run(['bash','scripts/just/build-webkit.sh','--prepare',upstream,pkgbuild],check=True)
        subprocess.run(['bash','scripts/just/build-webkit.sh','--stage-inputs',tmp],check=True)
        output = io.BytesIO()
        with tarfile.open(fileobj=output,mode='w:gz') as archive:
            for src in sorted(Path(tmp).iterdir()):
                archive.add(src,arcname=src.name)
        return base64.b64encode(output.getvalue()).decode(),pkgbuild.read_bytes()

def stop(job=None):
    vm = observed_instance(job) if job else instance()
    if not vm:
        raise RuntimeError('Approved warm builder missing')
    if vm and vm['status'] not in ('TERMINATED','STOPPING'):
        operation('/instances/'+VM+'/stop',{})
    for _ in range(60):
        vm = instance()
        if not vm or vm['status'] == 'TERMINATED':
            return
        time.sleep(4)
    raise RuntimeError('Stop timeout')

def heartbeat(job):
    attr = request(ZONE_API+'/instances/'+VM+'/getGuestAttributes?queryPath=appmage/heartbeat', missing=True)
    return next((int(item['value'].split(':')[1]) for item in (attr or {}).get('queryValue',{}).get('items',[])
                 if item['value'].startswith(job+':')), None)

def watch(job):
    last = None
    began = time.monotonic()
    until = began+REMAINING
    while time.monotonic() < until:
        vm = instance()
        phase = state(job)
        if phase != last:
            log.info('%s %s %s',job,vm['status'],phase)
            last = phase
        if phase.startswith(('done-','archived-')):
            return phase
        if phase.startswith('failed-') or vm['status'] == 'TERMINATED':
            raise RuntimeError('Builder did not finish: '+phase)
        if time.monotonic() - began > 180 and idle(phase, heartbeat(job), time.time()):
            raise RuntimeError('Builder idle or missing current heartbeat')
        time.sleep(30)
    raise TimeoutError('Campaign deadline reached')

def digest(file):
    with open(file,'rb') as data:
        return hashlib.file_digest(data,'sha256').hexdigest()

def verify_candidate(cache):
    values = dict(re.findall(r"^([A-Za-z0-9_]+):[^=\n]+=([^\n]*)$", cache, re.M))
    for key in ("ENABLE_JIT", "ENABLE_DFG_JIT", "ENABLE_FTL_JIT", "ENABLE_WEBASSEMBLY", "ENABLE_WEBASSEMBLY_BBQJIT", "ENABLE_WEBASSEMBLY_OMGJIT", "USE_SKIA"):
        if values.get(key) != "ON":
            raise ValueError("Missing optimized feature " + key)
    if values.get("CMAKE_BUILD_TYPE") != "Release" or not {"-O3", "-DNDEBUG"}.issubset(
            values.get("CMAKE_CXX_FLAGS_RELEASE", "").split()):
        raise ValueError("Unexpected release flags")
    for key in ("C_FLAGS", "CXX_FLAGS", "SHARED_LINKER_FLAGS", "EXE_LINKER_FLAGS"):
        flags = values.get("CMAKE_" + key, "").split()
        if [f for f in flags if f.startswith(("-flto", "-fno-lto"))] != ["-flto=thin"]:
            raise ValueError("Expected ThinLTO in " + key)

def verify_result(folder, expected):
    names = {PKG,RICE,SOUP,'CMakeCache.txt','PKGBUILD','SHA256SUMS'}
    with tarfile.open(folder/'result.tar','r:') as archive:
        entries = archive.getmembers()
        if len(entries) != len(names) or {m.name for m in entries} != names or not all(m.isfile() for m in entries):
            raise ValueError('Invalid archive inventory')
        for member in entries:
            with (folder/member.name).open('xb') as dest:
                shutil.copyfileobj(archive.extractfile(member),dest)
    manifest = (folder/'SHA256SUMS').read_text().splitlines()
    if sorted(manifest) != sorted(digest(folder/f)+'  '+f for f in names-{'SHA256SUMS'}):
        raise ValueError('Package digest mismatch')
    if (folder/'PKGBUILD').read_bytes() != expected:
        raise ValueError('Recipe mismatch')
    cache = (folder/'CMakeCache.txt').read_text()
    verify_candidate(cache)
    for key in ['ENABLE_WEB_RTC','USE_GSTREAMER_WEBRTC','ENABLE_MEDIA_STREAM']:
        if not re.search('^'+key+':[^=]+=ON$',cache,re.M):
            raise ValueError(key+' not enabled')
    if not re.search(r'^USE_LIBRICE:[^=]+=ON$', cache, re.M):
        raise ValueError('Expected Rice backend')
    for part in ('PROTO','IO'):
        if not re.search('^Rice_'+part+'_LIBRARY:FILEPATH=/usr/lib/librice-'+part.lower()+r'\.so$',cache,re.M):
            raise ValueError('Rice library not resolved: '+part)
    log.info('Verified %s SHA256 %s',PKG,digest(folder/PKG))

def idle(phase, heartbeat, now):
    return (phase not in ('setup','image','compile','upload','archive','restore')
            or not heartbeat or now - heartbeat > 180)

def snapshot_receipt(key, phase, obj, peak):
    match = re.fullmatch('archived-([0-9a-f]{64})-([0-9a-f]{32})',phase)
    if (not match or not key.startswith('cache/') or int(obj['size']) <= 0
            or not str(obj['generation']).isdigit()
            or base64.b64decode(obj['md5Hash'],validate=True).hex() != match[2]):
        raise ValueError('Unverified cache archive; retain builder')
    return dict(key=key,sha256=match[1],generation=obj['generation'],size=int(obj['size']),
                diskGB=max(30,math.ceil(peak*12/10**10)) if peak else 30)

def check_disks(disks):
    if len(disks)!=2 or {d['name'] for d in disks}!={VM+'-boot',VM+'-data'}:
        raise ValueError('Unexpected disk inventory')
    for disk in disks:
        labels = disk.get('labels',{})
        if labels.get('campaign')!='webkit' or labels.get('appmage-owner')!='cli-webkit':
            raise ValueError('Unowned disk')

def disk_list():
    return json.loads(cloud('compute','disks','list','--project='+PROJECT,
        '--filter=labels.campaign=webkit','--format=json(name,labels,zone,users,id)'))

def wind_up(job,key,phase):
    obj = request(STORAGE+'/'+BUCKET+'/o/'+quote(key,safe=''))
    peak = max((json.loads(f.read_text())['peak'] for f in ROOT.glob('*/usage.json')),default=0)
    receipt = snapshot_receipt(key,phase,obj,peak)
    vm = instance()
    if not vm or vm['status'] != 'TERMINATED' or listing() != 'TERMINATED':
        raise RuntimeError('Wind-up requires a verified stop')
    if not any(i['key']=='webkit-job' and i['value']==job for i in vm['metadata']['items']):
        raise RuntimeError('Builder job changed')
    disks = disk_list()
    check_disks(disks)
    if not all(d['zone'].endswith('/'+ZONE) and d['users']==[vm['selfLink']] for d in disks):
        raise RuntimeError('Unexpected disk attachments')
    if {d['source'].split('/')[-1] for d in vm['disks']} != {d['name'] for d in disks}:
        raise RuntimeError('Unexpected instance disks')
    record = ROOT/job/'receipt.json'
    record.write_text(json.dumps(receipt))
    shutil.copyfile(record,ROOT/'latest.json')
    if json.loads((ROOT/'latest.json').read_text()) != receipt:
        raise RuntimeError('Cache receipt missing')
    operation('/instances/'+VM,method='DELETE')
    for disk in disks:
        url = '/disks/'+disk['name']
        current = request(ZONE_API+url,missing=True)
        if current:
            if current['id'] != disk['id'] or current.get('users'):
                raise RuntimeError('Disk changed, stopping')
            operation(url,method='DELETE')
    if listing() or disk_list():
        raise RuntimeError('Campaign resources still present')
    log.info('Campaign removed. Cache %d bytes, next disk %d GB',receipt['size'],receipt['diskGB'])

def restore_options():
    from urllib.parse import urlparse,parse_qs
    receipt = json.loads((ROOT/'latest.json').read_text())
    signed = Path(os.environ['WEBKIT_RESTORE_URL_FILE'])
    if signed.stat().st_mode & 0o077:
        raise RuntimeError('Use a private file for restore')
    url = signed.read_text().strip()
    parsed = urlparse(url)
    # Path-style and virtual-hosted-style are both signed GCS URL forms;
    # gcloud storage sign-url emits the latter. Both pin this bucket and key.
    path_style = parsed.netloc=='storage.googleapis.com' and parsed.path=='/'+BUCKET+'/'+receipt['key']
    host_style = parsed.netloc==BUCKET+'.storage.googleapis.com' and parsed.path=='/'+receipt['key']
    if (parsed.scheme != 'https' or not (path_style or host_style)
            or parse_qs(parsed.query).get('generation') != [str(receipt['generation'])]
            or not re.fullmatch('[0-9a-f]{64}',receipt['sha256'])
            or not 30 <= receipt['diskGB'] <= 250):
        raise ValueError('Invalid signed archive URL or size')
    return receipt,url

def preflight(mode):
    if mode in ('spot', 'resume'):
        subprocess.run(['bash', 'scripts/test/webkit-bootstrap.sh'], check=True)

def start(mode):
    from fcntl import flock, LOCK_EX, LOCK_NB
    ROOT.mkdir(parents=True,exist_ok=True)
    lock = (ROOT/'controller.lock').open('a')
    flock(lock, LOCK_EX | LOCK_NB)
    if cloud('config','get-value','project') != PROJECT:
        raise RuntimeError('Unexpected project')
    vm = instance()
    if mode in ('spot', *MAINTENANCE) and not vm:
        raise RuntimeError('Approved warm builder missing')
    if vm and vm['status'] != 'TERMINATED':
        raise RuntimeError('Builder already active')
    if mode not in ('spot','wind-up','resume', *MAINTENANCE) or (mode=='wind-up' and not vm) or (mode=='resume' and vm):
        raise RuntimeError('Invalid campaign state')
    receipt,restore = restore_options() if mode=='resume' else ({},None)
    if vm:
        check_disks(disk_list())
    preflight(mode)
    rate = price()
    payload, expected = ("", None) if mode in ('wind-up', *MAINTENANCE) else recipe()
    job = uuid.uuid4().hex[:12]
    folder = ROOT/job
    folder.mkdir(mode=0o700)
    script = Path('scripts/just/webkit-guest.sh').read_text().replace('set -euo pipefail',
        f'set -euo pipefail\njob={job}\nmode={mode}\nfresh={"no" if vm else "yes"}\nrecipe={payload}',1)
    if mode == "clean-root":
        script = script.replace("# CLEANUP_PAYLOAD", cleanup_script())
    subprocess.run(['bash','-n'],input=script,text=True,check=True)
    if restore:
        script = script.replace('stage=setup', 'restore_sha='+receipt['sha256']+'\nstage=setup',1)
    ensure_bucket()
    key = f'cache/{job}.tar.zst' if mode=='wind-up' else f'jobs/{job}/result.tar'
    url = f'https://storage.googleapis.com/upload/storage/v1/b/{BUCKET}/o?uploadType=resumable&ifGenerationMatch=0'
    upload = request(url, {'name':key, 'contentType':'application/octet-stream'},session=True)
    # A restore unpacks the cache and still needs 64 GiB free for the build
    # (webkit-guest.sh require_space), so size the new disk above the archive's.
    body = plan(job,script,upload,min(250,receipt['diskGB']+80) if receipt else 250)
    if restore:
        body['metadata']['items'].append({'key':'restore','value':restore})
    log_upload = request(url, {'name':f'jobs/{job}/build.log','contentType':'text/plain'},session=True)
    body['metadata']['items'].append({'key':'log-upload','value':log_upload})
    started = time.monotonic()
    log.info('Starting %s job %s', VM,job)
    if vm:
        operation('/instances/'+VM+'/setScheduling',dict(body['scheduling'],maxRunDuration={'seconds':str(REMAINING)}))
        if instance()['scheduling']['maxRunDuration']['seconds'] != str(REMAINING):
            raise RuntimeError('Retry deadline missing')
        metadata = dict(fingerprint=vm['metadata']['fingerprint'], **body['metadata'])
        operation('/instances/'+VM+'/setMetadata',metadata)
    def run():
        if vm:
            operation('/instances/'+VM+'/start',{})
        else:
            operation('/instances',body)
        return watch(job)
    try:
        phase = supervise(run,stop,listing)
    finally:
        elapsed = time.monotonic()-started
        log.info('Elapsed %.0f seconds. Estimated compute USD %.4f', elapsed,elapsed*rate/3600)
        (folder/'elapsed.json').write_text(json.dumps(dict(seconds=elapsed,rate=rate)))
        try:
            cloud('storage','cp',f'gs://{BUCKET}/jobs/{job}/build.log',str(folder/'build.log'))
        except subprocess.CalledProcessError:
            log.warning('No guest diagnostics uploaded for %s',job)
    if mode in MAINTENANCE:
        expected_phase = "done-inspection" if mode == "inspect-root" else "done-cleanup"
        if phase != expected_phase or not (folder/"build.log").stat().st_size:
            raise RuntimeError("Missing root inspection evidence")
        return
    if mode=='wind-up':
        return wind_up(job,key,phase)
    collect_result(folder, key, phase, expected, elapsed, rate)

def collect_result(folder, key, phase, expected, elapsed, rate):
    match = re.fullmatch('done-([0-9a-f]{64})-([0-9]+)',phase)
    if not match:
        raise ValueError('Missing result digest')
    cloud('storage','cp',f'gs://{BUCKET}/{key}',str(folder/'result.tar'))
    if digest(folder/'result.tar') != match[1]:
        raise ValueError('Result digest mismatch')
    verify_result(folder,expected)
    peak = int(match[2])
    (folder/'usage.json').write_text(json.dumps(dict(seconds=elapsed,rate=rate,peak=peak)))
    log.info('Peak %d bytes, next disk %d GB',peak,max(30,math.ceil(1.2*peak/1e9)))

def observed_instance(job):
    vm = instance()
    if not vm or [i["value"] for i in vm["metadata"]["items"] if i["key"] == "webkit-job"] != [job]:
        raise RuntimeError("Builder job changed")
    if str(vm["scheduling"]["maxRunDuration"]["seconds"]) != str(BUILD_SECONDS):
        raise RuntimeError("Unexpected job deadline")
    return vm

def observe_until_stop(job):
    """Reconnect only. Never turn a failed observation into another start."""
    previous = None
    while True:
        try:
            vm = observed_instance(job)
            started = datetime.fromisoformat(vm["lastStartTimestamp"]).timestamp()
            now = time.time()
            if vm["status"] in ("TERMINATED", "STOPPING") or now >= started + BUILD_SECONDS:
                break
            phase = state(job)
            if previous != phase:
                log.info("%s %s %s", job, vm["status"], phase)
                previous = phase
            if phase.startswith(("done-", "failed-")) or idle(phase, heartbeat(job), now):
                break
        except (OSError, subprocess.SubprocessError):
            log.warning("Observation unavailable, retrying the same job")
        time.sleep(30)
    observed_instance(job)
    stop(job)
    final = observed_instance(job)
    if listing() != "TERMINATED" or final["status"] != "TERMINATED":
        raise RuntimeError("ALERT: builder stop not verified")
    log.info("Verified TERMINATED by listing")
    return final

def observe(job):
    from fcntl import flock, LOCK_EX, LOCK_NB
    if not re.fullmatch("[0-9a-f]{12}", job):
        raise ValueError("Expected original job ID")
    lock = (ROOT/"controller.lock").open("a")
    flock(lock, LOCK_EX | LOCK_NB)
    folder = ROOT/job
    rate = json.loads((folder/"elapsed.json").read_text())["rate"]
    cost(rate)
    if cloud("config", "get-value", "project") != PROJECT:
        raise RuntimeError("Unexpected project")
    final = observe_until_stop(job)
    started = datetime.fromisoformat(final["lastStartTimestamp"])
    stopped = datetime.fromisoformat(final["lastStopTimestamp"])
    elapsed = (stopped - started).total_seconds()
    if elapsed < 0:
        raise RuntimeError("Stop timestamp predates job")
    (folder/"observed.json").write_text(json.dumps(dict(seconds=elapsed, rate=rate)))
    log.info("Observed %.0f seconds. Estimated compute USD %.4f", elapsed, elapsed*rate/3600)
    phase = state(job)
    log.info("Final phase %s", phase)
    if not (folder/"build.log").exists():
        cloud("storage", "cp", f"gs://{BUCKET}/jobs/{job}/build.log", str(folder/"build.log"))
    if not phase.startswith("done-"):
        raise RuntimeError("Builder did not complete")
    if not (folder/"usage.json").exists():
        collect_result(folder, f"jobs/{job}/result.tar", phase, recipe()[1], elapsed, rate)

def status():
    vm = instance()
    if not vm:
        log.info('Builder absent')
        return
    log.info('Builder %s',vm['status'])
    if vm['status']=='RUNNING':
        job = next(i['value'] for i in vm['metadata']['items'] if i['key']=='webkit-job')
        phase = state(job)
        log.info('Job %s %s',job,phase)
        if idle(phase,heartbeat(job),time.time()):
            raise RuntimeError('ALERT: running without active build phase')

if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO,format='%(asctime)s %(levelname)s %(message)s')
    os.umask(0o077)
    mode = sys.argv[1].removeprefix('--')
    REMAINING = deadline(mode)
    if mode == 'observe':
        observe(sys.argv[2])
    elif mode == 'status':
        status()
    else:
        start(mode)
