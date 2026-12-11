#!/usr/bin/env python3
"""Probe: can our local rendered Chrome fetch Indeed jobs (no proxy, no paid API)?"""
import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path('/root/tweetytweets/scripts')))
from browser import Session, ensure_chrome, http_json  # noqa: E402

URL = 'https://www.indeed.com/jobs?q=react&l=remote'


async def probe():
    ensure_chrome(url=URL)
    tabs = http_json('/json/list')
    pages = [t for t in tabs if t.get('type') == 'page' and t.get('url') != 'about:blank'] or \
            [t for t in tabs if t.get('type') == 'page']
    ws = pages[0]['webSocketDebuggerUrl']
    async with Session(ws) as s:
        await s.goto(URL, settle=9.0)
        html_len = await s.eval('document.documentElement.outerHTML.length')
        title = await s.eval('document.title + " | " + location.hostname')
        jobs = await s.eval('document.querySelectorAll(".job_seen_beacon, .jobTitle").length')
        jobsnl = await s.eval('document.querySelectorAll("[data-jk]").length')

        print(f'html: {html_len} bytes | {title} | jobcards: {jobs} | data-jk: {jobsnl}')
        print('VERDICT: ' + ('INDEED RENDERED, JOBS VISIBLE' if (jobs > 0 or jobsnl > 0) else 'BLOCKED/CHALLENGE PAGE'))


asyncio.run(probe())