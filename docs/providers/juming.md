# Juming Domain Name Abuse Reporting Platform

## Channel

- **Platform:** `https://www.juming.com/jubao_sy.htm` ("聚名网域名滥用在线投诉举报平台")
- **Fraud & phishing form:** `https://www.juming.com/jubao_dyjb.htm` ("欺诈·钓鱼举报"); its script is `/pub/platform/juming/site/jubao/js/jubao.js?v=2`
- **Registrar covered:** `3758`, Hefei Juming Network Technology Co., Ltd
- **Mailbox routed to this form:** `ymn@juming.com` (registrar RDAP abuse contact). It answers every mailed report with an automated "please submit your report via the platform below" (production issues #13 and #15, 2026-12-05). The generic browser agent then stopped on the form with `needs_input`, because it can read no mailed code and has no phone.

## Access (captcha / mailed code)

- Anonymous form; no login.
- **Mailed code:** `POST /qt/zxts_fayxyz` with `{ token, email }` mails a 6-digit code. Without a slider token it answers `{"code":-113,"msg":"抱歉，验证失败请重新完成滑动验证！"}`.
- **Slider:** Juming's own `captcha-sdk` 1.0.0 (`https://tlyzoss.beiyongzhan.com/sdk/captcha/releases/1.0.0/…`), a slide-to-the-end widget: `.captcha-slider`, thumb `.captcha-slider__thumb[role=slider]`, rail `.captcha-slider__track`. It renders in a layer popup when "发送验证码" (`.jb_fsyzm`) is clicked without a token. `POST /captcha/verify` scores the track and returns `{verified, token, session_id, risk_level}`. The page stores `yzm_tlyz = {"code": token, "sessionId": …}` and clicks the button again, which posts the code request. A trusted CDP drag over about 0.6 s, eased, passed it on 2026-12-06 (`risk_level: low`).
- **Solver:** Browser Fabric's llm-captcha solver passes it with its `juming-slider` adapter (llm-captcha `f47dbab`). The provider clicks "发送验证码" (`.jb_fsyzm`) once, through the page's jQuery, and then only watches the page: a second click would open a second slider, and leaving the page while `<html data-captcha-state>` reads `solving` loses the solve. In production the code request followed about 7 s after the popup opened; the wait is bounded at 60 s. Outcomes, all before the marker:
  - `/qt/zxts_fayxyz` answers `code 1`: the code was mailed; it is read over IMAP.
  - it answers `-113`: the slider token was refused. The page reopens the slider, but nobody solves it again, so this ends the attempt as a safe retry.
  - `data-captcha-state="failed"`: the solver gave up; the wait throws at once, a safe retry.
  - no answer within 60 s: a safe retry.
- **Code mail:** from `"聚名网Juming.Com" <email@chaicp.com>`, subject `邮箱编号(NNN),在线投诉验证邮箱验证码`, body `您的验证码是：<font color="#0000ff">713315</font> [有效期为10分钟]`. The code is valid for 10 minutes.

## Fields

`POST /qt/tj_zxts`, sent by layui's form submit as `application/x-www-form-urlencoded`. layui numbers `name[]` fields by their position among same-named inputs on the page.

| name | required | value |
| --- | --- | --- |
| `sf` | yes | reporter type: `1` person (个人), `2` organisation (企业); we send `2` |
| `tslx` | yes | hidden complaint group, `2` on this page |
| `email` | yes | the service mailbox the code was mailed to |
| `code` | yes | the mailed 6-digit code |
| `lxdh` | yes | "联系方式" contact (placeholder "请输入您的电话"); `ABUSE_REPORTER_PHONE` |
| `jblx[i]` | yes | checkboxes in page order: `诈骗信息/钓鱼邮件`, `欺诈钓鱼网站/仿冒网站` (phishing), `提供数字货币在线交易`, `其他` (malware) |
| `sm` | yes | description, "举报说明" |
| `hfwz` | yes | "合法网站" legitimate website: the imitated brand's site, or our case page |
| `file` | no | the empty file input |
| `jbym_fj[i]` | yes (client) | upload paths |
| `yms_info` | yes | JSON `{ "<registered domain>": "<link>" }`, built from the domain rows |

## Attachments

`POST /qt/jubao` multipart: `zd=file`, `sc=1`, `file=<blob>` (gif, jpg, png, pdf, at most 8 MB). It answers `{"code":1,"msg":"上传成功!","data":"user/0/jubao/<name>.png"}`. A very small file is refused: `{"code":-1,"msg":"文件上传失败:文件过小!"}`.

## Response & replies

- **Success:** `{"code":1,"data":"<receipt number>"}`; the page shows "投诉案件回执编号<data>…系统将自动发送通知邮件至您的联系邮箱". The receipt is the confirmation ID, and Juming's mail naming "回执编号<id>" is matched to the route by it.
- **Refusal:** any other `code`, with `msg`; this is a known rejection.

## Configuration

```text
ABUSE_REPORTER_PHONE=<the service's contact phone, international format, e.g. +49 89 1234567>
```

Without it (or with a value that is not an E.164 number) a Juming route settles `needs_human` before any request, with "set ABUSE_REPORTER_PHONE".
