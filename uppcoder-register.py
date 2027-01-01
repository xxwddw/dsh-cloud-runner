import os, json, random, time, sys
from playwright.sync_api import sync_playwright

username = os.environ['UPP_USERNAME']
email = os.environ['UPP_EMAIL']
password = os.environ['UPP_PASSWORD']
UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'

with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(
        user_data_dir='/tmp/upp_runner_profile', headless=False,
        args=['--no-sandbox', '--disable-dev-shm-usage',
              '--disable-blink-features=AutomationControlled',
              '--disable-quic', '--no-first-run', '--no-default-browser-check',
              '--window-size=1440,900'],
        locale='en-US', timezone_id='America/New_York', user_agent=UA,
        viewport={'width': 1400, 'height': 860})
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    page.on('response', lambda r: print('RESP', r.status, r.url[:130], flush=True)
            if ('pat/' in r.url or 'register_v2' in r.url) else None)
    try:
        page.goto('https://portal.uppcoder.com/', wait_until='domcontentloaded', timeout=60000)
        page.wait_for_timeout(2000)
        page.goto('https://portal.uppcoder.com/auth/register', wait_until='domcontentloaded', timeout=60000)
        page.wait_for_selector('input[name="username"]', timeout=45000)
        print('LOADED', flush=True)
    except Exception as e:
        print('GOTO ERR', str(e)[:300], flush=True)
        ctx.close()
        raise SystemExit(1)

    def fill_form():
        page.fill('input[name="first_name"]', 'DSH')
        page.fill('input[name="last_name"]', 'Cloud')
        page.fill('input[name="username"]', username)
        page.fill('input[name="email"]', email)
        page.fill('input[name="password"]', password)
        page.fill('input[name="confirm_password"]', password)
        if page.locator('input[type="checkbox"]').count():
            page.locator('input[type="checkbox"]').first.check()

    fill_form()
    for rd in range(25):
        page.locator('.register-turnstile').scroll_into_view_if_needed()
        page.wait_for_timeout(400)
        rect = page.locator('.register-turnstile').bounding_box()
        if not rect:
            print('NO WIDGET', flush=True)
            break
        tx = rect['x'] + 26 + random.uniform(-4, 4)
        ty = rect['y'] + 34 + random.uniform(-4, 4)
        sx, sy = rect['x'] + 270, rect['y'] + 100
        page.mouse.move(sx, sy)
        for s in range(1, 18):
            page.mouse.move(sx + (tx - sx) * s / 18 + random.uniform(-3, 3),
                            sy + (ty - sy) * s / 18 + random.uniform(-3, 3))
            page.wait_for_timeout(random.randint(12, 55))
        page.mouse.down()
        page.wait_for_timeout(random.randint(60, 140))
        page.mouse.up()
        print('ROUND', rd, 'CLICK', round(tx), round(ty), flush=True)
        for i in range(10):
            tok = page.locator('input[name="cf-turnstile-response"]').input_value()
            if tok:
                print('TOKEN OK len=', len(tok), 'rd=', rd, flush=True)
                res = page.evaluate("""async ({username,password,email,token}) => {
                  const r=await fetch('/api/auth/register_v2',{method:'POST',headers:{'Content-Type':'application/json','X-Turnstile-Token':token},
                    body:JSON.stringify({account_type:'standard',user:{username,password,email,full_name:'DSH Cloud',accept_terms:true}})});
                  return {status:r.status,body:await r.text()};
                }""", {'username': username, 'password': password, 'email': email, 'token': tok})
                print('UPP_RESULT', json.dumps(res, ensure_ascii=False), flush=True)
                ctx.close()
                raise SystemExit(0)
            page.wait_for_timeout(1500)
        if rd % 4 == 3:
            page.goto('https://portal.uppcoder.com/auth/register', wait_until='domcontentloaded', timeout=60000)
            page.wait_for_selector('input[name="username"]', timeout=45000)
            fill_form()
        else:
            try:
                page.evaluate('window.turnstile && window.turnstile.reset()')
            except Exception:
                pass
        page.wait_for_timeout(2000)
    print('UPP_RESULT', json.dumps({'status': 0, 'body': 'ALL_ROUNDS_FAILED'}), flush=True)
    ctx.close()
