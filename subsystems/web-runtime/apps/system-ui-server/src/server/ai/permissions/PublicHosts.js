// Which host names belong together, written out: a pattern would also fit names anyone can register.

// Google's own search domains (google.com and one per country), as Google publishes them.
const GOOGLE = `com ad ae al am as at az ba be bf bg bi bj bs bt by ca cat cd cf cg ch ci cl cm cn cv cz de dj dk dm dz ee es fi fm fr
  ga ge gg gl gm gr gy hn hr ht hu ie im iq is it je jo kg ki kz la li lk lt lu lv md me mg mk ml mn mu mv mw ne nl no nr nu pl pn ps pt
  ro rs ru rw sc se sh si sk sm sn so sr st td tg tl tm tn to tt vu ws
  com.af com.ag com.ar com.au com.bd com.bh com.bn com.bo com.br com.bz com.co com.cu com.cy com.do com.ec com.eg com.et com.fj com.gh
  com.gi com.gt com.hk com.jm com.kh com.kw com.lb com.ly com.mm com.mt com.mx com.my com.na com.ng com.ni com.np com.om com.pa com.pe
  com.pg com.ph com.pk com.pr com.py com.qa com.sa com.sb com.sg com.sl com.sv com.tj com.tr com.tw com.ua com.uy com.vc com.vn
  co.ao co.bw co.ck co.cr co.id co.il co.in co.jp co.ke co.kr co.ls co.ma co.mz co.nz co.th co.tz co.ug co.uk co.uz co.ve co.vi co.za co.zm co.zw`;
const google = new Set(GOOGLE.split(/\s+/u).map((ending) => `google.${ending}`));
export const GOOGLE_HOSTS = Object.freeze({ test: (host) => google.has(String(host).replace(/^www\./u, "")) });

// Two-part endings under which people register a name (from the Public Suffix List): the third part from the
// right is the site there ("bbc.co.uk"), and only there.
export const PUBLIC_SUFFIXES = new Set(`co.uk org.uk ac.uk gov.uk me.uk net.uk ltd.uk plc.uk sch.uk nhs.uk
  com.au net.au org.au edu.au gov.au asn.au id.au co.nz org.nz net.nz ac.nz govt.nz geek.nz school.nz
  co.in net.in org.in firm.in gen.in ind.in ac.in edu.in res.in gov.in nic.in com.pk edu.pk gov.pk org.pk com.bd edu.bd gov.bd org.bd com.lk com.np org.np gov.np
  co.jp or.jp ne.jp ac.jp go.jp ed.jp co.kr or.kr ac.kr go.kr re.kr ne.kr com.cn net.cn org.cn gov.cn edu.cn ac.cn com.hk org.hk edu.hk gov.hk com.tw org.tw edu.tw gov.tw
  com.sg org.sg edu.sg gov.sg com.my org.my edu.my gov.my co.id or.id ac.id go.id web.id co.th or.th ac.th go.th in.th com.ph org.ph edu.ph gov.ph com.vn edu.vn gov.vn
  com.br net.br org.br gov.br edu.br com.ar org.ar gob.ar edu.ar com.mx org.mx gob.mx edu.mx com.co org.co gov.co edu.co com.pe org.pe gob.pe edu.pe com.ec com.uy com.ve com.bo com.py co.cr
  co.za org.za ac.za gov.za web.za co.ke or.ke ac.ke go.ke com.ng org.ng edu.ng gov.ng com.gh edu.gh gov.gh com.eg edu.eg gov.eg co.tz co.ug co.zw co.zm co.bw co.ma
  com.tr org.tr edu.tr gov.tr co.il org.il ac.il gov.il com.sa org.sa edu.sa gov.sa co.ae ac.ae gov.ae com.kw com.qa com.lb com.jo com.bh com.om
  com.ua org.ua gov.ua com.pl org.pl net.pl edu.pl gov.pl com.pt com.es org.es com.gr com.cy com.mt com.ro co.at or.at ac.at gv.at co.hu com.ru`.split(/\s+/u));
