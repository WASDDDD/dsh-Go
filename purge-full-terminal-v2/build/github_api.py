import argparse, json, os, urllib.request, urllib.error

def api(path, method='GET', body=None):
    secrets = json.load(open(os.path.expanduser('~/.dsh/bot/secrets.json')))['secrets']
    token = next(s['value'] for s in secrets if s.get('name') == 'GITHUB_TOKEN')
    req = urllib.request.Request('https://api.github.com' + path,
        data=None if body is None else json.dumps(body).encode(), method=method,
        headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json',
                 'Content-Type': 'application/json', 'User-Agent': 'dshgo-build'})
    try:
        with urllib.request.urlopen(req, timeout=45) as r:
            data = r.read()
            return {'http_status':r.status} if not data else json.loads(data)
    except urllib.error.HTTPError as e:
        data = e.read().decode()
        try: data = json.loads(data)
        except ValueError: data = {'message':data[:1000]}
        return {'http_status':e.code, 'error':data}

if __name__ == '__main__':
    p=argparse.ArgumentParser();p.add_argument('path');p.add_argument('--method',default='GET');p.add_argument('--body');a=p.parse_args()
    print(json.dumps(api(a.path,a.method,None if a.body is None else json.loads(a.body)),ensure_ascii=False,indent=2))
