"""Download every published bulk snapshot; never restrict to imported train numbers.

Python 3.7+, standard library only. Resumable downloads and content-addressed gzip.
Run from any directory: python scripts/cache-timetables.py --downloads PATH
"""
import argparse, csv, gzip, hashlib, io, json, re, time, zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'data/timetables'
CODE = re.compile(r'^[A-Z]*\d+[A-Z]?(?:/[A-Z]*\d+[A-Z]?)*$')

def request(url):
    for attempt in range(4):
        try:
            return urlopen(Request(url, headers={'User-Agent': 'rail-atlas-public-timetable-cache'}), timeout=90)
        except HTTPError as e:
            # Do not rotate hosts or evade access controls.
            if e.code in (400, 401, 403, 404): raise
            if e.code == 429: time.sleep(min(60, int(e.headers.get('Retry-After', '30'))))
            elif e.code >= 500: time.sleep(2 ** attempt)
            else: raise
        except OSError:
            if attempt == 3: raise
            time.sleep(2 ** attempt)
    raise RuntimeError('Retries exhausted: ' + url)

def getjson(url):
    with request(url) as r: return json.load(r)

def download(url, target):
    if target.exists(): return
    tmp = target.with_suffix(target.suffix + '.part')
    with request(url) as r, tmp.open('wb') as f:
        while True:
            block = r.read(1024 * 1024)
            if not block: break
            f.write(block)
    tmp.replace(target)

def aliases(code):
    # Full slash-separated codes only; expand abbreviated G123/6 to G126.
    parts = code.upper().split('/')
    result = [parts[0]]
    for part in parts[1:]:
        if part.isdigit():
            m = re.match(r'([A-Z]*)(\d+)$', parts[0])
            if m: part = m[1] + m[2][:-len(part)] + part
        result.append(part)
    return list(dict.fromkeys(result))

def rhythm(path):
    raw = json.loads(path.read_text(encoding='utf-8-sig'))
    records = []
    for key, stops in raw.items():
        if not isinstance(stops, list) or len(stops) < 2: continue
        codes = list(dict.fromkeys(s.get('station_train_code', '').upper() for s in stops))
        codes = [c for c in codes if CODE.fullmatch(c)]
        if not codes: continue
        ordered = sorted(stops, key=lambda s: int(s['station_no']))
        rows = [[s['station_name'], s.get('arrive_time', ''), s.get('start_time', ''),
                 int(s.get('arrive_day_diff') or 0)] for s in ordered]
        records.append({'id': key, 'codes': list(dict.fromkeys(a for c in codes for a in aliases(c))), 'stops': rows})
    return records, 0

def gtfs(path):
    records = []
    skipped = 0
    with zipfile.ZipFile(str(path)) as z:
        def rows(name): return csv.DictReader(io.TextIOWrapper(z.open(name), encoding='utf-8-sig'))
        names = {s['stop_id']: s['stop_name'] for s in rows('stops.txt')}
        trips = {}
        dates = {}
        if 'calendar_dates.txt' in z.namelist():
            for d in rows('calendar_dates.txt'):
                if d['exception_type'] == '1': dates.setdefault(d['service_id'], []).append(d['date'])
        for t in rows('trips.txt'):
            c = t.get('trip_short_name', '').upper()
            if t['trip_id'].startswith('DUMMY') or not CODE.fullmatch(c):
                skipped += 1
                continue
            route = t.get('route_id','').upper()
            codes = aliases(c)
            if '/' in route and CODE.fullmatch(route) and c in aliases(route):
                codes = list(dict.fromkeys(codes + aliases(route)))
            trips[t['trip_id']] = {'id': t['trip_id'], 'codes': codes, 'stops': [], 'service': t['service_id']}
        for s in rows('stop_times.txt'):
            t = trips.get(s['trip_id'])
            if t is None: continue
            def clock(value):
                if not value: return '', 0
                h, m = value.split(':')[:2]
                return '%02d:%s' % (int(h) % 24, m), int(h) // 24
            arrival, day = clock(s['arrival_time'])
            departure, depday = clock(s['departure_time'])
            t['stops'].append((int(s['stop_sequence']), [names[s['stop_id']], arrival, departure, day, depday]))
        for t in trips.values():
            t['stops'] = [s[1] for s in sorted(t['stops'])]
            service = t.pop('service')
            if service in dates: t['dates'] = sorted(set(dates[service]))
            if len(t['stops']) >= 2: records.append(t)
    return records, skipped

def save_snapshot(records, date, source, skipped):
    # Identical train objects deduplicated within each snapshot, aliases reference all variants.
    records.sort(key=lambda r: r['id'])
    index = {}
    for i, r in enumerate(records):
        for code in r['codes']: index.setdefault(code, []).append(i)
    data = json.dumps({'schema': 1, 'records': records, 'index': index}, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    digest = hashlib.sha256(data).hexdigest()
    file = digest + '.json.gz'
    if not (OUT / file).exists():
        tmp = (OUT/file).with_suffix('.tmp')
        with tmp.open('wb') as target:
            with gzip.GzipFile(filename='', mode='wb', fileobj=target, compresslevel=9, mtime=0) as compressed:
                compressed.write(data)
        tmp.replace(OUT/file)
    return dict(date=date, source=source, file=file, sha256=digest, trains=len(index), schedules=len(records), excludedSynthetic=skipped, bytes=(OUT/file).stat().st_size)


def sync():
    index = OUT/'index.json'
    catalog = json.loads(index.read_text('utf8'))
    feeds = json.loads((ROOT/'scripts/feeds-lock.json').read_text('utf8'))
    existing = {item['id']:item for item in catalog['snapshots']}
    for feed in feeds:
        tag = feed['id']
        assert re.fullmatch(r'gtfs-[0-9]{8}-[0-9]{6}',tag)
        url = 'https://github.com/wensimehrp/chinese-railway-gtfs/releases/download/'+tag+'/output_gtfs.zip'
        assert url == feed['url']
        if tag in existing and existing[tag].get('codeIndex',1)>=feed.get('codeIndex',1) and (OUT/existing[tag]['file']).exists(): continue
        path = Path(tag+'.zip')
        download(url,path)
        assert hashlib.sha256(path.read_bytes()).hexdigest()==feed['sha256']
        records,skip=gtfs(path)
        assert len(records)==feed['schedules'] and len(records)>10000
        d=tag.split('-')[1]
        item=save_snapshot(records,d[:4]+'.'+d[4:6]+'.'+d[6:],'chinese-railway-gtfs (CC BY 4.0)',skip)
        item.update(id=tag,url=url,codeIndex=feed.get('codeIndex',1))
        existing[tag]=item
    catalog.update(discovered=len(existing),snapshots=sorted(existing.values(),key=lambda s:(s['date'],s['id'])),generatedAt=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))
    index.write_text(json.dumps(catalog,ensure_ascii=False,indent=2),'utf8')

if __name__=='__main__': sync()
