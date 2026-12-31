"""Controller for the approved WebKit builds on a regular cloud machine. No guest cloud identity."""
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

# One build: restore the cache, build, save the cache, release the machine and its disks. All of it stays below LIMIT_USD.
# The limit is checked before the build only, and the time for saving is set aside there. Saving and releasing are never
# refused for their cost: a machine or disk that stays costs more.
LIMIT_USD = 2.60
ARCHIVE_SECONDS = 2700
START_STOP_SECONDS = 300
SHORTEST_BUILD = 7500
LONGEST_BUILD = 14400
# Every saved cache has its own name. The index names the current one and the one before; only read-back caches are in it.
CACHE_INDEX = 'cache/current.json'
OLD_CACHE_KEY = 'cache/webkit.tar.zst'
CACHE_NAME = re.compile(r'cache/webkit-[0-9a-f]{12}\.tar\.zst')
REMAINING = ARCHIVE_SECONDS
SOUP = 'libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst'
RICE = 'appmage-librice-0.4.3-3-x86_64.pkg.tar.zst'
PROJECT = 'appmage'
ZONE = 'us-central1-a'
BUCKET = 'appmage-webkit-315582913888'
PROJECT_NUMBER = BUCKET.rsplit('-', 1)[1]
VM = 'appmage-webkit-builder'
MACHINE = 'n2d-standard-16'
ROOT = Path('.runtime/webkit')
ZONE_API = f'https://compute.googleapis.com/compute/v1/projects/{PROJECT}/zones/{ZONE}'
STORAGE = 'https://storage.googleapis.com/storage/v1/b'
PKG = 'webkitgtk-6.0-2.54.5-1.4-x86_64.pkg.tar.zst'
UPLOAD = f'https://storage.googleapis.com/upload/storage/v1/b/{BUCKET}/o'
# gcloud writes every command with its result, tokens included, into log files unless told not to.
GCLOUD_ENV = dict(os.environ, CLOUDSDK_CORE_DISABLE_FILE_LOGGING='1')
log = logging.getLogger('webkit')

class CloudError(RuntimeError):
    def __init__(self, code, reason):
        super().__init__(f'Cloud API status {code}: {reason}')
        self.code = code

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
    """Seconds for the steps with a fixed time. A build gets what the limit leaves, see build_seconds."""
    return 600 if mode in MAINTENANCE else ARCHIVE_SECONDS

def build_seconds(rate):
    """The longest build at this hourly price that still leaves the money for saving the cache."""
    if not 0 < rate < 100:
        raise ValueError('Refusing compute quote')
    seconds = min(LONGEST_BUILD, int(LIMIT_USD*3600/rate) - ARCHIVE_SECONDS - START_STOP_SECONDS)
    if seconds < SHORTEST_BUILD:
        raise ValueError('Refusing compute quote outside the approved budget')
    return seconds

def price():
    page_url = 'https://cloud.google.com/products/compute/pricing/general-purpose'
    with urlopen(Request(page_url, headers={'User-Agent':'Mozilla/5.0'}), timeout=180) as r:
        page = r.read().decode()
    # The page shows one region at a time and is delivered with this one selected.
    if not re.search(r'aria-selected="true" data-value="Iowa \(us-central1\)"', page) or page.count(f'<p>{MACHINE}</p>') != 1:
        raise ValueError('Cannot verify Iowa table')
    row = page.split(f'<p>{MACHINE}</p>', 1)[1].split('</tr>', 1)[0]
    rate = float(re.search(r'\$([.0-9]+) / 1 hour', row)[1])
    log.info('Iowa regular price USD %.6f/hour', rate)
    return rate

def rate_for(mode):
    """The price now. Only a build needs it; the other steps go on without it."""
    try:
        return price()
    except Exception:
        if mode == 'spot':
            raise
        log.warning('No price available, going on without a cost estimate')
        return 0.0

def plan(job, script, upload, size, build=None, key=''):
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
             'enable-guest-attributes':'TRUE', 'webkit-job':job,
             # The build whose result is on the data disk, and the name under which its cache is being saved.
             'webkit-build':build or job, 'cache-key':key}
    return dict(name=VM, machineType=f'zones/{ZONE}/machineTypes/{MACHINE}',
                labels=labels, serviceAccounts=[], disks=[disk(True),disk(False)],
                networkInterfaces=[dict(network='global/networks/default',
                    accessConfigs=[dict(type='ONE_TO_ONE_NAT', name='External NAT')])],
                scheduling=dict(provisioningModel='STANDARD', preemptible=False, instanceTerminationAction='STOP',
                    automaticRestart=False, onHostMaintenance='TERMINATE', maxRunDuration=dict(seconds=str(REMAINING))),
                metadata=dict(items=[dict(key=k,value=v) for k,v in items.items()]))

def passing(error):
    """Whether a later try may succeed: the network, or the service itself."""
    return error.code in (408,429) or error.code >= 500 if isinstance(error,CloudError) else True

def patient(step, tries=20):
    for left in range(tries-1,-1,-1):
        try:
            return step()
        except (OSError, subprocess.SubprocessError, CloudError) as error:
            if not left or not passing(error):
                raise
            log.warning('Cloud not reachable, trying again')
            time.sleep(30)

def supervise(run, stop, listing):
    try:
        return run()
    finally:
        try:
            patient(stop)
        finally:
            left = patient(listing)
            if left not in ('TERMINATED', ''):
                raise RuntimeError('ALERT: builder stop not verified')
            log.info('Verified TERMINATED by listing' if left else 'No machine exists. See --status for leftovers')

def cloud(*args, timeout=100):
    return subprocess.check_output(['gcloud', *args, '--quiet'], text=True, timeout=timeout, env=GCLOUD_ENV).strip()

def request(url, data=None, method=None, session=False, missing=False):
    """A plain read is tried again after a short failure, a change never."""
    step = lambda: send(url, data, method, session, missing)
    if data is not None or method:
        return step()
    for _ in range(4):
        try:
            return step()
        except (OSError, subprocess.SubprocessError, CloudError) as error:
            if not passing(error):
                raise
            time.sleep(10)
    return step()

def send(url, data, method, session, missing):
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
        try:
            info = json.loads(error.read() or b'{}').get('error', {})
            reason = (info.get('errors') or [{}])[0].get('reason')
        except (ValueError, AttributeError, OSError):
            reason = 'no reason given'
        raise CloudError(error.code, reason) from None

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
        # Whatever the machine was started for, the provider has to stop it by itself.
        seconds = int(policy.get('maxRunDuration',{}).get('seconds',0))
        if (vm.get('serviceAccounts') or policy.get('instanceTerminationAction') != 'STOP'
                or policy.get('provisioningModel') != 'STANDARD'
                or (vm.get('status') != 'TERMINATED' and not 0 < seconds <= LONGEST_BUILD)
                or not vm['machineType'].endswith('/'+MACHINE)):
            raise RuntimeError('Unexpected builder settings')
    return vm

def entry(vm, name):
    return next((i['value'] for i in vm['metadata']['items'] if i['key']==name), '')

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
    if not bucket.get('versioning',{}).get('enabled'):
        raise RuntimeError('The bucket has to keep earlier versions')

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
        return
    if vm['status'] not in ('TERMINATED','STOPPING'):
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
    last, failures = None, 0
    began = time.monotonic()
    until = began+REMAINING
    while time.monotonic() < until:
        try:
            vm, phase, beat = instance(), state(job), heartbeat(job)
        except (OSError, subprocess.SubprocessError, CloudError) as error:
            # The builder works on without us, and the provider stops it at its deadline.
            failures += 1
            if failures > 20 or not passing(error):
                raise
            log.warning('Observation unavailable, looking again')
            time.sleep(30)
            continue
        failures = 0
        if not vm:
            raise RuntimeError('Builder disappeared')
        if phase != last:
            log.info('%s %s %s',job,vm['status'],phase)
            last = phase
        if phase.startswith(('done-','archived-')):
            return phase
        if phase.startswith('failed-') or vm['status'] == 'TERMINATED':
            raise RuntimeError('Builder did not finish: '+phase)
        if time.monotonic() - began > 180 and idle(phase, beat, time.time()):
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
    return (phase not in ('setup','image','compile','upload','archive','readback','restore')
            or not heartbeat or now - heartbeat > 180)

def snapshot_receipt(key, phase, obj, peak):
    match = re.fullmatch('archived-([0-9a-f]{64})-([0-9a-f]{32})',phase)
    if (not match or not key.startswith('cache/') or int(obj['size']) <= 0
            or not str(obj['generation']).isdigit()
            or base64.b64decode(obj['md5Hash'],validate=True).hex() != match[2]):
        raise ValueError('Unverified cache archive; retain builder')
    return dict(key=key,sha256=match[1],generation=obj['generation'],size=int(obj['size']),
                diskGB=min(250,max(30,math.ceil(peak*12/10**10))))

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

def object_url(key):
    return STORAGE+'/'+BUCKET+'/o/'+quote(key,safe='')

def saved_caches():
    """The caches that were read back, the current one first, and the version of the index."""
    index = request(object_url(CACHE_INDEX), missing=True)
    if index:
        return request(object_url(CACHE_INDEX)+'?alt=media&generation='+str(index['generation']))['caches'], str(index['generation'])
    # Before there was an index: one name, with its checksum beside it.
    obj = request(object_url(OLD_CACHE_KEY), missing=True)
    meta = (obj or {}).get('metadata',{})
    if not re.fullmatch('[0-9a-f]{64}', meta.get('sha256','')):
        return [], '0'
    return [dict(key=OLD_CACHE_KEY, sha256=meta['sha256'], generation=str(obj['generation']),
                 size=int(obj['size']), diskGB=int(meta.get('diskGB',0)))], '0'

def usable(cache):
    """The cache is still in the bucket as it was confirmed."""
    obj = request(object_url(cache['key'])+'?generation='+cache['generation'], missing=True)
    return bool(obj and int(obj['size'])==cache['size'] and re.fullmatch('[0-9a-f]{64}',cache['sha256'])
                and 30 <= cache['diskGB'] <= 250)

def unconfirmed():
    """Uploads of ours that no index names: interrupted or replaced ones."""
    named = {(c['key'],c['generation']) for c in saved_caches()[0]}
    found, page = [], ''
    while True:
        part = request(STORAGE+'/'+BUCKET+'/o?versions=true&prefix='+quote('cache/webkit',safe='')+page)
        # Of the one name used before the index only the earlier versions: the live one is replaced by a confirmed cache.
        found += [(o['name'],str(o['generation'])) for o in part.get('items',[])
                  if CACHE_NAME.fullmatch(o['name']) or (o['name']==OLD_CACHE_KEY and o.get('timeDeleted'))]
        if not part.get('nextPageToken'):
            return [o for o in found if o not in named]
        page = '&pageToken='+quote(part['nextPageToken'],safe='')

def drop_object(key, generation):
    request(object_url(key)+'?generation='+generation, method='DELETE', missing=True)

def confirm(cache):
    """Make a read-back cache the current one. The one before stays; older ones and interrupted uploads go."""
    caches, version = saved_caches()
    if caches and caches[0]['key']==cache['key'] and caches[0]['generation']==cache['generation']:
        return
    keep = [cache]+[c for c in caches if usable(c)][:1]
    request(UPLOAD+'?uploadType=media&name='+quote(CACHE_INDEX,safe='')+'&ifGenerationMatch='+version, {'caches':keep}, 'POST')
    if saved_caches()[0] != keep:
        raise RuntimeError('Cache not recorded; retain builder')
    for old in dict.fromkeys([(c['key'],c['generation']) for c in caches if c not in keep]+unconfirmed()):
        drop_object(*old)

def finish_saving(phase):
    """After the builder has read the cache back: name it as the current one, then release the machine."""
    vm = instance()
    key = entry(vm,'cache-key')
    peak = max((json.loads(f.read_text())['peak'] for f in ROOT.glob('*/usage.json')),default=0)
    cache = snapshot_receipt(key,phase,request(object_url(key)),peak)
    data = [d for d in disk_list() if d['name']==VM+'-data']
    if len(data)!=1:
        raise RuntimeError('Unexpected disk inventory')
    confirm(dict(cache,build=entry(vm,'webkit-build'),disk=data[0]['id']))
    release()

def release():
    """Delete the machine and its disks once the cache of that very disk is confirmed. Goes on where it was interrupted."""
    caches = saved_caches()[0]
    saved = caches[0] if caches else {}
    vm, disks = instance(), disk_list()
    if not vm and not disks:
        log.info('Nothing left to release')
        return
    if vm:
        check_disks(disks)
        if vm['status'] != 'TERMINATED' or listing() != 'TERMINATED':
            raise RuntimeError('Release requires a verified stop')
        if not all(d['zone'].endswith('/'+ZONE) and d['users']==[vm['selfLink']] for d in disks):
            raise RuntimeError('Unexpected disk attachments')
        if {d['source'].split('/')[-1] for d in vm['disks']} != {d['name'] for d in disks}:
            raise RuntimeError('Unexpected instance disks')
    if any(d['labels'].get('appmage-owner')!='cli-webkit' for d in disks):
        raise ValueError('Unowned disk')
    data = next((d for d in disks if d['name']==VM+'-data'),None)
    if (data and data['id']!=saved.get('disk')) or (vm and entry(vm,'webkit-build')!=saved.get('build')) or not saved or not usable(saved):
        raise RuntimeError('The cache of this disk is not saved: --wind-up saves it, --clean-up releases without saving')
    if vm:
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
    log.info('Machine and disks removed. Cache %s, %d bytes, next disk %d GB',saved['key'],saved['size'],saved['diskGB'])

def restore_options():
    """The confirmed caches with their read addresses, the current one first."""
    caches = [c for c in saved_caches()[0] if usable(c)]
    if not caches:
        raise RuntimeError('No saved build cache. A build from nothing takes hours and needs its own approval')
    return [(c,signed_url(c['key'],c['generation'])) for c in caches[:2]]

def tested(build):
    """The package of this build is here and was checked (collect_result writes this record last)."""
    return bool(re.fullmatch('[0-9a-f]{12}',build)) and (ROOT/build/'usage.json').exists()

def save_cache():
    """Save the cache of a finished build and release the machine. Can be repeated after any interruption."""
    vm = instance()
    if not vm:
        return release()
    saved = saved_caches()[0]
    build = entry(vm,'webkit-build')
    if saved and saved[0].get('build')==build and vm['status']=='TERMINATED':
        return release()
    phase = ''
    if entry(vm,'cache-key'):
        # An earlier run was saving. Wait for it if it is still at work; its archive counts if it was read back.
        phase = observe_until_stop(entry(vm,'webkit-job'))[1] if vm['status']!='TERMINATED' else state(entry(vm,'webkit-job'))
    elif vm['status']!='TERMINATED':
        raise RuntimeError('The build is still running: --observe '+build)
    if not phase.startswith('archived-'):
        if not tested(build):
            raise RuntimeError(f'Build {build} is not finished and checked: --observe {build} collects it, --clean-up releases without saving')
        phase = start('wind-up')
    finish_saving(phase)

def leftovers():
    """Everything of ours in the project: (kind, name, id, place, ours by label, description)."""
    found = []
    for kind in ('instances','disks','snapshots','images','addresses'):
        extra = ['--no-standard-images'] if kind=='images' else []
        for item in json.loads(cloud('compute',kind,'list','--project='+PROJECT,*extra,
                '--filter=labels.campaign=webkit OR name:appmage-webkit*','--format=json')):
            labels = item.get('labels') or {}
            place = ('--zone=' if 'zone' in item else '--region=')+(item.get('zone') or item.get('region','')).split('/')[-1]
            if kind in ('snapshots','images'):
                place = ''
            elif place=='--region=':
                place = '--global'
            size = item.get('sizeGb') or item.get('diskSizeGb')
            found.append((kind,item['name'],str(item['id']),place,
                          labels.get('campaign')=='webkit' and labels.get('appmage-owner')=='cli-webkit',
                          ' '.join(filter(None,[item.get('status',''),size and size+' GB',item.get('creationTimestamp','')]))))
    return found+[('cache',key,generation,'',True,'upload without confirmation') for key,generation in unconfirmed()]

def unsaved_build():
    """The finished, checked build on the machine's disk that no cache holds, or ''."""
    vm = instance()
    build = entry(vm,'webkit-build') if vm else ''
    return build if tested(build) and (saved_caches()[0] or [{}])[0].get('build')!=build else ''

def show(found):
    for kind,name,number,_,ours,about in found:
        log.info('%s %s %s %s%s',kind,name,number,about,'' if ours else ' (not labelled as ours: --clean-up leaves it)')
    if not found:
        log.info('No machine, disk, snapshot, image, address or unconfirmed upload of ours')

def clean_up(code=None):
    """Show the leftovers with a code; with that code remove exactly what was shown."""
    found = leftovers()
    show(found)
    mine = [f for f in found if f[4]]
    if not mine:
        return
    build = unsaved_build()
    if build:
        log.warning('The disk holds the finished build %s, which is not saved: --wind-up saves it, --clean-up deletes it',build)
    expected = hashlib.sha256(json.dumps([f[:3] for f in mine]).encode()).hexdigest()[:8]
    if code != expected:
        log.info('Nothing removed. To remove what is listed: just build-webkit --clean-up %s', expected)
        return
    vm = instance()
    if vm and vm['status']!='TERMINATED':
        job = entry(vm,'webkit-job')
        if not idle(state(job),heartbeat(job),time.time()):
            raise RuntimeError('The builder is at work')
        patient(stop)
    if any(f[0]=='disks' for f in mine) and not any(usable(c) for c in saved_caches()[0]):
        raise RuntimeError('No confirmed cache in the bucket: the disk may be the only copy')
    for kind,name,number,place,_,_ in mine:
        if kind=='cache':
            drop_object(name,number)
            continue
        # A disk goes with its machine when it was created that way.
        if (kind,name,number) in [f[:3] for f in leftovers()]:
            cloud('compute',kind,'delete',name,'--project='+PROJECT,*filter(None,[place]),timeout=600)
    left = [f for f in leftovers() if f[4]]
    if left:
        show(left)
        raise RuntimeError('Not everything is gone')
    log.info('Removed')

def signed_url(key, generation=None):
    """A read address for one object, for the builder, which has no cloud identity. Never log it."""
    from urllib.parse import urlparse
    signer = Path(os.environ['WEBKIT_SIGNING_KEY'])
    if signer.stat().st_mode & 0o077:
        raise RuntimeError('Use a private file for the signing key')
    pin = [f'--query-params=generation={generation}'] if generation else []
    url = cloud('storage','sign-url',f'gs://{BUCKET}/{key}','--duration=2h','--region=us-central1',
                f'--private-key-file={signer}',*pin,'--format=value(signed_url)')
    parsed = urlparse(url)
    path_style = parsed.netloc=='storage.googleapis.com' and parsed.path=='/'+BUCKET+'/'+key
    host_style = parsed.netloc==BUCKET+'.storage.googleapis.com' and parsed.path=='/'+key
    if parsed.scheme != 'https' or not (path_style or host_style):
        raise ValueError('Unexpected signed address')
    return url

def preflight(mode):
    if mode == 'spot':
        subprocess.run(['bash', 'scripts/test/webkit-bootstrap.sh'], check=True)

def start(mode):
    """One run of the builder. Returns the last phase that it reported."""
    global REMAINING
    vm = instance()
    if mode not in ('spot','wind-up',*MAINTENANCE):
        raise RuntimeError('Unknown step')
    if mode != 'spot' and not vm:
        raise RuntimeError('Builder missing')
    if vm and vm['status'] != 'TERMINATED':
        raise RuntimeError('Builder already active')
    if mode=='spot' and vm and tested(entry(vm,'webkit-build')) and (saved_caches()[0] or [{}])[0].get('build')!=entry(vm,'webkit-build'):
        log.warning('The earlier build on this disk was not saved; its files are used for this one')
    disks = disk_list()
    if vm:
        check_disks(disks)
    elif disks:
        raise RuntimeError('Disks of an earlier run remain: see --status and --clean-up')
    # Everything that saving needs later is checked before money is spent: the bucket, a confirmed cache, the signing key.
    ensure_bucket()
    restore = restore_options() if mode=='spot' else []
    preflight(mode)
    rate = rate_for(mode)
    REMAINING = build_seconds(rate) if mode=='spot' else deadline(mode)
    log.info('%d seconds at most, compute USD %.4f', REMAINING, rate*REMAINING/3600)
    payload, expected = recipe() if mode=='spot' else ("", None)
    job = uuid.uuid4().hex[:12]
    build = entry(vm,'webkit-build') if mode != 'spot' else job
    folder = ROOT/job
    folder.mkdir(mode=0o700)
    # Written first, so that --observe can take over when this controller ends.
    (folder/'elapsed.json').write_text(json.dumps(dict(seconds=0,rate=rate)))
    script = Path('scripts/just/webkit-guest.sh').read_text().replace('set -euo pipefail',
        f'set -euo pipefail\njob={job}\nbuild={build}\nmode={mode}\nfresh={"no" if vm else "yes"}\n'
        f'restore_shas="{" ".join(c["sha256"] for c,_ in restore)}"\nrecipe={payload}',1)
    if mode == "clean-root":
        script = script.replace("# CLEANUP_PAYLOAD", cleanup_script())
    subprocess.run(['bash','-n'],input=script,text=True,check=True)
    saving = mode=='wind-up'
    key = f'cache/webkit-{job}.tar.zst' if saving else f'jobs/{job}/result.tar'
    previous, extra = '0', {}
    if saving:
        # gcloud signs an address only for an object that exists. No index names it until it was read back.
        with tempfile.NamedTemporaryFile() as empty:
            cloud('storage','cp',empty.name,f'gs://{BUCKET}/{key}','--if-generation-match=0')
        previous = str(request(object_url(key))['generation'])
        extra['verify'] = signed_url(key)
    for name,(_,address) in zip(('restore','restore-previous'),restore):
        extra[name] = address
    sessions = UPLOAD+'?uploadType=resumable&ifGenerationMatch='
    upload = request(sessions+previous, {'name':key, 'contentType':'application/octet-stream'},session=True)
    extra['log-upload'] = request(sessions+'0', {'name':f'jobs/{job}/build.log','contentType':'text/plain'},session=True)
    # A restore unpacks the cache and still needs 64 GiB free for the build
    # (webkit-guest.sh require_space), so size the new disk above the archive's.
    body = plan(job,script,upload,min(250,max([c['diskGB'] for c,_ in restore],default=170)+80),build,key if saving else '')
    body['metadata']['items'] += [{'key':k,'value':v} for k,v in extra.items()]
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
        except subprocess.SubprocessError:
            log.warning('No guest diagnostics uploaded for %s',job)
    if mode in MAINTENANCE:
        expected_phase = "done-inspection" if mode == "inspect-root" else "done-cleanup"
        if phase != expected_phase or not (folder/"build.log").stat().st_size:
            raise RuntimeError("Missing root inspection evidence")
    if mode=='spot':
        collect_result(folder, key, phase, expected, elapsed, rate)
    return phase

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
    return vm

def observe_until_stop(job):
    """Reconnect only. Never turn a failed observation into another start. Returns the machine and its last phase."""
    previous = None
    while True:
        try:
            vm = observed_instance(job)
            started = datetime.fromisoformat(vm["lastStartTimestamp"]).timestamp()
            now = time.time()
            if vm["status"] in ("TERMINATED", "STOPPING") or now >= started + int(vm["scheduling"]["maxRunDuration"]["seconds"]):
                break
            phase = state(job)
            if previous != phase:
                log.info("%s %s %s", job, vm["status"], phase)
                previous = phase
            # A machine that has just started has nothing to report yet, as in watch().
            if phase.startswith(("done-", "archived-", "failed-")) or (now - started > 180 and idle(phase, heartbeat(job), now)):
                break
        except (OSError, subprocess.SubprocessError, CloudError) as error:
            if not passing(error):
                raise
            log.warning("Observation unavailable, retrying the same job")
        time.sleep(30)
    patient(lambda: observed_instance(job))
    patient(lambda: stop(job))
    final = observed_instance(job)
    if listing() != "TERMINATED" or final["status"] != "TERMINATED":
        raise RuntimeError("ALERT: builder stop not verified")
    log.info("Verified TERMINATED by listing")
    return final, previous if previous and previous.startswith(('done-','archived-','failed-')) else state(job)

def observe(job):
    if not re.fullmatch("[0-9a-f]{12}", job):
        raise ValueError("Expected original job ID")
    folder = ROOT/job
    rate = json.loads((folder/"elapsed.json").read_text())["rate"]
    final, phase = observe_until_stop(job)
    started = datetime.fromisoformat(final["lastStartTimestamp"])
    stopped = datetime.fromisoformat(final["lastStopTimestamp"])
    elapsed = (stopped - started).total_seconds()
    if elapsed < 0:
        raise RuntimeError("Stop timestamp predates job")
    (folder/"observed.json").write_text(json.dumps(dict(seconds=elapsed, rate=rate)))
    log.info("Observed %.0f seconds. Estimated compute USD %.4f", elapsed, elapsed*rate/3600)
    log.info("Final phase %s", phase)
    if not (folder/"build.log").exists():
        cloud("storage", "cp", f"gs://{BUCKET}/jobs/{job}/build.log", str(folder/"build.log"))
    if not phase.startswith("done-"):
        raise RuntimeError("Builder did not complete")
    if not tested(job):
        # An interrupted download leaves files behind; the comparison starts with none.
        for name in (PKG,RICE,SOUP,'CMakeCache.txt','PKGBUILD','SHA256SUMS'):
            (folder/name).unlink(missing_ok=True)
        collect_result(folder, f"jobs/{job}/result.tar", phase, recipe()[1], elapsed, rate)

def status():
    show(leftovers())
    for cache,role in zip(saved_caches()[0],('current','previous')):
        log.info('Cache %s: %s, %d bytes, %s',role,cache['key'],cache['size'],'usable' if usable(cache) else 'MISSING')
    vm = instance()
    if not vm:
        log.info('Builder absent')
        return
    log.info('Builder %s, build %s',vm['status'],entry(vm,'webkit-build'))
    if vm['status']=='RUNNING':
        job = entry(vm,'webkit-job')
        phase = state(job)
        log.info('Job %s %s',job,phase)
        if idle(phase,heartbeat(job),time.time()):
            raise RuntimeError('ALERT: running without active build phase')

def main(mode, *rest):
    if cloud('config','get-value','project') != PROJECT:
        raise RuntimeError('Unexpected project')
    if mode == 'status':
        return status()
    from fcntl import flock, LOCK_EX, LOCK_NB
    ROOT.mkdir(parents=True,exist_ok=True)
    with (ROOT/'controller.lock').open('a') as lock:
        flock(lock, LOCK_EX | LOCK_NB)
        if mode == 'observe':
            observe(*rest)
            log.info('Next: --wind-up saves the cache and releases the machine')
        elif mode == 'clean-up':
            clean_up(*rest)
        elif mode == 'wind-up':
            save_cache()
        elif mode in ('spot','resume'):
            # The package is here and checked when start returns. Then the cache is saved and the machine released.
            start('spot')
            save_cache()
        else:
            start(mode)

if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO,format='%(asctime)s %(levelname)s %(message)s')
    os.umask(0o077)
    main(sys.argv[1].removeprefix('--'), *sys.argv[2:])
