# Tatort for non-mail lures, Russia sanctions, free qualified signatures

Date: 2026-12-06. Scope: three legal questions for phishing.support (operator Samuel Scheit, private individual, Bavaria). Research only; no code. Builds on [investigation-routes-all-ways.md](investigation-routes-all-ways.md). Facts marked **[unverified]** still need a primary-source check or a test submission. This is research, not legal advice.

---

## 0. Answers in one table

| Question | Answer |
|---|---|
| 1a. User only *saw* a lure sent to them personally (SMS, WhatsApp/Telegram, DM), entered nothing: Tatort at their location? | **Yes, arguable but not settled.** Attempted fraud (§ 263 Abs. 2, § 22 StGB) has a Tatort where the intended result was meant to occur (§ 9 Abs. 1 Var. 4 StGB); the Federal Government reads mere sending as attempted § 263 (BT-Drs. 16/9160). § 269 does **not** reliably give a Tatort (abstract endangerment offence → no Erfolgsort under the BGH line). Same analysis as for mail. |
| 1b. User *entered data* | **Yes, stronger.** If they paid anything or the data were used against their German account: completed § 263/§ 263a with the damage in Germany (Erfolgsort). Data entered but not yet used: only § 263a Abs. 3 Nr. 2 preparation (no Erfolgsort); Tatort rests on the attempt argument as in 1a; the user is a Verletzter once damage occurs. |
| 1c. Untargeted ad or search result | **Weaker; usually yes for Germany as a whole, doubtful for the viewer's town.** German law applies when the ad targets German users (intended result in Germany). Whether the attempt has already begun for one viewer is open (trap cases, BGHSt 43, 177). Venue then follows the first StA that takes the case, or the BGH designates one (§ 13a StPO). |
| 1d. Correction to the earlier doc | The claim "§ 269 'Gebrauchen' is completed where the recipient perceives the mail, so the inbox is a Tatort" is **not safe**. Use attempted § 263/§ 263a (§ 9 Abs. 1 Var. 4) as the main argument and § 269 only as a supplementary one. |
| 2a. Complaint to MVD / Prosecutor General | **Permitted.** MVD is not on the EU asset-freeze list (only Canada and Ukraine list it); a criminal complaint is neither funds, economic resources nor a commercial "service". |
| 2a. FinCERT (Bank of Russia) | **Permitted** for one-off reports. Art. 5a(4) of Reg. 833/2014 only bans transactions over the CBR's reserves and assets. A regular free data feed to a Russian state body could count as a "service to the Government of Russia" that needs prior authorisation (Art. 5n(4)) **[unclear; ask BAFA first]**. |
| 2a. Roskomnadzor | **Do not send.** It is listed under Reg. 269/2014; the blocking route runs via FinCERT and the Prosecutor General anyway. |
| 2b. BI.ZONE | **No.** BI.ZONE (LLC Bizon, INN 9701036178) is **itself listed** in Annex I to Reg. 269/2014 (EU Financial Sanctions Files since Dec 2023). Threat data that BI.ZONE resells is plausibly an "economic resource". |
| 2b. F6 (ex F.A.C.C.T./Group-IB Russia) | **Allowed, with care.** Not EU- or OFAC-listed (only Ukraine's NSDC lists it) **[verify against the EU FSF before first contact]**. One-way abuse reports are not "IT consultancy" or "managed security services" (Art. 5n(1)(e),(i)). No contract, no regular managed feed. |
| 2b. Kaspersky | **Allowed.** Not sanctioned in the EU. The BSI warning (2022) and the US measures (Entity List, sales ban, 12 executives on the SDN list, not the company) do not bind a German private individual. Prefer Kaspersky Labs GmbH (Ingolstadt), an EU entity. |
| 2c. MVD e-reception without Gosuslugi | **No.** Since 23 May 2025 (MVD Order No. 200 of 04.04.2025), e-requests need a verified ESIA (Gosuslugi) account and a reply address in a Russian domain. Use a signed paper letter. |
| 2c. FinCERT by mail from a foreigner | **Not an official public intake.** fincert@cbr.ru is a backup channel for registered information-exchange participants. A mail may be read, but there is no duty to process it. The Bank of Russia's public reception needs Gosuslugi; post to 107016 Moscow, Neglinnaya 12, k. V, or its anonymous report route, are the alternatives. |
| 3a. Free QES today | **No permanently free QES.** sign-me (D-Trust): identification by Personalausweis is free, but each QES costs 5 coins (100 coins = €34.90, about €1.75 per signature). Skribble: 14-day trial with 20 QES, but identification costs €22.50. |
| 3b. Free QES via EUDI wallet | **Yes, from 2027.** eIDAS Art. 5a(5)(g) obliges wallets to offer QES free of charge to natural persons (Member States may restrict this to non-professional use). Germany's wallet "d-you" launches 2 Jan 2027; QES is planned "during 2027", not at launch. |
| 3c. LT and PL accept a German QES? | **Yes by law** (eIDAS Art. 25(2)–(3)). **LT also free without a QES:** the police FAQ accepts a scanned hand-signed request plus an ID copy by e-mail. **PL:** prosecutors expect a handwritten signature, a QES or ePUAP; national procedural form may still restrict channels (CJEU C-302/23). |
| 3d. Free signed channel in Germany | **Yes: Mein Justizpostfach (MJP).** Free, BundID/eID login, reaches courts **and Staatsanwaltschaften**, legally a "sicherer Übermittlungsweg" (§ 32a Abs. 4 Nr. 4 StPO) that replaces the QES (§ 32a Abs. 3), with an automatic receipt confirmation (§ 32a Abs. 5). De-Mail is dead (last provider ends 31.12.2026; no new accounts). |
| 3e. Automatic per-item QES via API for free | **No.** No provider offers it free. A natural person's QES requires sole control (SCAL2, per-signature or per-batch user authorisation); fully unattended signing is not compatible. Batch signing with one approval per batch is the practical maximum (paid). |

---

## 1. Tatort for non-mail lures

### 1.1 Legal frame

- **§ 9 Abs. 1 StGB** ([text](https://www.gesetze-im-internet.de/stgb/__9.html)): the offence is committed wherever the perpetrator acted, where "der zum Tatbestand gehörende Erfolg eingetreten ist **oder nach der Vorstellung des Täters eintreten sollte**". The last variant (the "vorgestellter Erfolgsort") exists for attempts: an attempted result offence has a Tatort wherever, in the perpetrator's plan, the result was to occur.
- **BGH line, internet cases:**
  - The perpetrator's Handlungsort is where they physically are; neither the server location nor the reach of an upload creates a Handlungsort (BGH 3 StR 88/14, 19.08.2014, [HRRS](https://www.hrr-strafrecht.de/hrr/3/14/3-88-14.php)).
  - **Abstract endangerment offences have no Erfolgsort** (3 StR 88/14 on § 86a; 3 StR 449/15 on § 130; 2 ARs 220/24 of 17.07.2024 on § 261, all per [strafrecht-digital.com](https://www.strafrecht-digital.com/tatortbestimmung-im-internet/)).
  - Only effects that belong to the statutory definition count; indirect consequences at the victim's residence do not (BGH 1 StR 519/05; OLG Koblenz 1 Ws 427/11: for fraud the result is where the victim makes the disposition, not their residence as such).
- **§ 269 StGB** protects the security of legal dealings, like § 267, and is classed as an abstract endangerment offence. Under the BGH line it therefore has **no Erfolgsort**. "Gebrauchen" (making the data accessible to the person to be deceived) is an act of the perpetrator, located where they act. Part of the literature disagrees, but no court has held that receiving a phishing message creates a § 269 Tatort **[no decision found]**. This weakens § 2.1 of the earlier doc: § 269 is a supplementary argument, not the anchor.
- **Attempted fraud is the anchor.** The Federal Government's answer BT-Drs. 16/9160 (09.05.2008, p. 4, [PDF](https://dserver.bundestag.de/btd/16/091/1609160.pdf)): "kommt für die bloße Versendung ein versuchter Betrug (§ 263 Abs. 2 StGB) in Betracht, wenn etwa der Empfänger die Phishing-E-Mail nicht öffnet, vernichtet, den mitübersandten Link nicht anklickt oder das gefälschte Onlineformular nicht ausfüllt." The government sees the disposition in the concrete endangerment caused by entering the data (p. 3). Once attempted § 263 is accepted, § 9 Abs. 1 Var. 4 puts a Tatort where the deceived person was meant to make the disposition: the recipient.
- **Counter-position (credential phishing → § 263a):** KG, 02.05.2012, (3) 121 Ss 40/12: obtaining access data by phishing is not yet an attempted § 263a; the attempt starts only when the data are used ([burhoff](https://blog.burhoff.de/2012/08/computerbetrug-schon-versuch/)). Since 18.03.2021, **§ 263a Abs. 3 Nr. 2 StGB** makes obtaining "Passwörter oder sonstige Sicherungscodes" a completed preparatory offence ([text](https://www.gesetze-im-internet.de/stgb/__263a.html)). It has no Erfolgsort (preparation, abstract endangerment), and the Handlungsort lies abroad.
- **Completed offences:** a transfer with phished data is § 263a (BGH 4 StR 559/11, 11.01.2012, per [traub.legal](https://www.traub.legal/wissen/computerbetrug-263a-stgb/)). The damage occurs on the German account, which is a domestic Erfolgsort. A victim who pays a fake fee or buys in a fake shop commits the disposition themselves: completed § 263 with the result in Germany.
- **§ 202a / § 202c:** entering data voluntarily is not "Überwindung einer Zugangssicherung" by the perpetrator. The later login with the data is § 202a, acted abroad (Strafantrag needed, § 205, unless public interest). Merely sending a lure is not § 202c (BT-Drs. 16/9160, p. 4: no Verschaffen yet, attempt not punishable). Neither offence gives a Tatort at the recipient.
- **Distance-offence attempt start:** for traps aimed at an indeterminate victim, the attempt starts when the perpetrator lets events run and the victim's approach is expected (BGHSt 43, 177, "Giftfalle"). Applied by analogy: a message delivered to a named recipient is a finished act from the perpetrator's side, so the attempt has started. A paid ad or SEO page is a trap for anyone, and the attempt toward a viewer is arguable once that viewer actually meets it **[analogy, no phishing decision found]**.

### 1.2 Per case

| Case | Offence giving the Tatort | Tatort at the reporter's location? | Strength |
|---|---|---|---|
| (a) Personal lure (SMS with spoofed sender, WhatsApp/Telegram message, DM, call), nothing entered | Attempted § 263 (BT-Drs. 16/9160), § 9 Abs. 1 Var. 4; § 269 as a supplement | Yes: the intended disposition was to happen where the recipient is | Medium: government view, KG counter-view for pure credential phishing; stronger when the lure asks for a payment (parcel fee, "unlock fee") |
| (a') Lure with an immediate payment request (fake fee, fake shop, investment, advance fee) | Attempted § 263, a classic distance fraud | Yes | Strong |
| (b) Data entered, not (yet) used | § 263a Abs. 3 Nr. 2 (abroad, no Erfolgsort) + attempted § 263 per (a) | Yes via (a); the user is affected and should file | Medium |
| (b') Data entered and used (debit, card charge, account takeover), or money paid | Completed § 263 / § 263a, damage on a German account | Yes: Erfolgsort where the damage occurs (account, bank); in practice the StA at the victim's residence takes it | Strong; the user is Verletzter (Klageerzwingung § 172, Strafantrag) |
| (c) Untargeted ad / search result / public post, user only looked | Attempted § 263 only if the attempt has begun toward this viewer (trap analogy) | Germany: yes when the targeting is German (language, German brand, geo-targeted ad). The viewer's town: doubtful | Weak to medium; prosecutors will take it if bundled with real victims |
| (c') Ad/search result, user entered data or paid | As (b)/(b') | Yes | Medium/strong |

Practical consequence for phishing.support: personally addressed lures (mail, SMS, messenger, DM) are equivalent. Ads and search results count as Tatort evidence mainly when the reporter interacted with the site or someone was harmed. Record for each report: the channel, whether the lure was addressed to the reporter, what they entered, and whether money moved.

### 1.3 What the reporter must state (witness statement)

Minimum for a Strafanzeige under § 158 StPO (no form required) that a prosecutor can use as a Tatort basis:

1. Full name, address (residence = venue), date of birth, and readiness to testify as a witness.
2. Where they were when the lure reached them (in Germany), date and time with time zone, and the device.
3. Channel and sender: phone number / alphanumeric sender ID, messenger handle and user ID, social account URL, the ad advertiser shown and the "why am I seeing this" information, or the search query and result position.
4. That the message was **addressed to them** (their own number or account), or that it was an ad or search result.
5. The lure verbatim (screenshot plus exported text or file), the URL, and the brand impersonated.
6. What they did: only looked / clicked / entered data (which categories: password, card, TAN, ID) / paid (amount, account, time).
7. Any damage or follow-up: debits, logins, new SMS, bank contact, card blocked. For § 263a/§ 202a cases, an explicit **Strafantrag** ("Ich stelle Strafantrag aus allen rechtlichen Gründen") so that offences requiring an application are covered (§ 205, § 263 Abs. 4/§ 248a for small amounts).
8. Consent to phishing.support passing the statement and evidence to the StA, and a request for the Aktenzeichen and the closing notice (§ 171 StPO).

phishing.support can attach the technical evidence (preserved HTML, DNS/WHOIS, hosting, cluster). The witness part must come from the person who received the lure.

### 1.4 Which prosecutor is competent

- **Venue:** § 7 StPO (place of the offence per § 9 StGB) → the reporter's location for (a)/(b), the account location for (b'). § 8 (suspect's residence) and § 9 (place of arrest) are unknown at the start. With several venues, the StA that opens first has priority (§ 12). Related cases can be joined (§ 13). If German law applies but no German venue exists, the BGH designates a court (§ 13a; BGH 2 ARs 4/16, already in the earlier doc).
- **Prosecutor's office:** local competence follows the court (§ 143 Abs. 1 GVG). The Länder may concentrate cases at one office (§ 143 Abs. 4 GVG), which is the basis of the Zentralstellen. **Any** StA, police station or Amtsgericht must accept a complaint (§ 158 Abs. 1 StPO) and forward it. The reporter files locally; the Zentralstelle takes over "herausgehobene" cases. For Samuel: Bavaria → AG München → LG München I → **StA München I** **[likely; confirm court district]**, with escalation to the ZCB.
- **Universal free intake:** each StA's EGVP inbox via **Mein Justizpostfach** (§ 3.4). The address directory (SAFE) is built into MJP, so no e-mail address needs verifying.

**Cybercrime units per Land** (they take cases of special importance; ordinary single cases stay with the local StA):

| Land | Unit | Source | Postal address |
|---|---|---|---|
| Baden-Württemberg | Cybercrime-Zentrum BW (CCZ) at GenStA Karlsruhe, statewide since 01.01.2024 (absorbed the Mannheim/Stuttgart units) | [GenStA Karlsruhe](https://generalstaatsanwaltschaft-karlsruhe.justiz-bw.de/pb/,Lde/1222140) | GenStA Karlsruhe, Hoffstraße 10, 76133 Karlsruhe **[unverified]** |
| Bayern | Zentralstelle Cybercrime Bayern (ZCB) at GenStA Bamberg, since 2015 | [justiz.bayern.de](https://www.justiz.bayern.de/gerichte-und-behoerden/generalstaatsanwaltschaft/bamberg/spezial_1.php) | Wilhelmsplatz 1, 96047 Bamberg **[unverified]**; MJP via BayernID or BundID |
| Berlin | StA Berlin, Abteilung 257 (organised cybercrime) | [berlin.de](https://www.berlin.de/staatsanwaltschaft/aufgaben/organisierte-kriminalitaet/) | Turmstraße 91, 10559 Berlin **[unverified]** |
| Brandenburg | StA Cottbus, Schwerpunkt Computerkriminalität | Wikipedia only **[unverified]**; Brandenburg's StAs accept MJP ([sta.brandenburg.de](https://staatsanwaltschaften.brandenburg.de/sta/de/e-justiz/elektronischer-rechtsverkehr/)) | **[unverified]** |
| Bremen | StA Bremen, special Dezernate for §§ 202a, 263a, 269, 303a/b (0.3 FTE in 2024) | [GVP StA Bremen](https://www.staatsanwaltschaft.bremen.de/sixcms/media.php/13/GVP+StA+Bremen+Komplettfassung.pdf) | **[unverified]** |
| Hamburg | StA Hamburg, Abteilungen 72/74 ("Computersachen"), Dezernat 18 IT investigations | [org chart 2024](https://justiz.hamburg.de/resource/blob/641742/e4bea4e4c4dec8793701fff274bcd10f/organisation-organigramm-gensta-hh-2023-do-data.pdf) | Kaiser-Wilhelm-Straße 100, 20355 Hamburg **[unverified]** |
| Hessen | ZIT (Zentralstelle zur Bekämpfung der Internetkriminalität) at GenStA Frankfurt | [BKA](https://www.bka.de/DE/Presse/Listenseite_Pressemitteilungen/2023/Presse2023/230405_Cyberkriminelle.html) | **[unverified]** |
| Mecklenburg-Vorpommern | Schwerpunktstaatsanwaltschaft Rostock, Abteilung Cybercrime (active 2026) | [all-about-security](https://www.all-about-security.de/cyberangriff-auf-planet-ic-webseiten-von-kommunen-und-unternehmen-in-mecklenburg-vorpommern-nicht-erreichbar/) | **[unverified]** |
| Niedersachsen | Zentralstelle Cybercrime Niedersachsen (ZCN) at GenStA Oldenburg, seat Osnabrück, since 01.06.2026 (replaced Göttingen/Osnabrück/Verden) | [MJ Niedersachsen](https://www.mj.niedersachsen.de/startseite/aktuelles/presseinformationen/neue-landesweit-zustandige-cybercrime-zentralstelle-fur-niedersachsen-251762.html) | **[unverified]** |
| Nordrhein-Westfalen | ZAC NRW at StA Köln | [Wikipedia](https://de.wikipedia.org/wiki/Zentrale_Ansprechstelle_Cybercrime) | Am Justizzentrum 13, 50939 Köln **[unverified]** |
| Rheinland-Pfalz | Landeszentralstelle Cybercrime (LZC) at GenStA Koblenz, since 01.10.2014 | [gstko.justiz.rlp.de](https://gstko.justiz.rlp.de/zentrale-stellen/landeszentralstelle-cybercrime-lzc) | **[unverified]** |
| Saarland | StA Saarbrücken, Abteilung XII Cybercrime (since 10/2021) | [saarland.de](https://www.saarland.de/mdj/DE/pressemitteilungen/2021/pm_33_2021_staatsanwaltschaft_cyberkriminalit%C3%A4t.html) | **[unverified]** |
| Sachsen | Zentralstelle Cybercrime Sachsen (ZCS) at GenStA Dresden; StA Dresden and Leipzig are focus offices since 09/2023 | [REVOSax](https://www.revosax.sachsen.de/vorschrift/20199-VwV-Zentralstelle-Cybercrime-Sachsen), [medienservice](https://www.medienservice.sachsen.de/medien/news/1069131) | **[unverified]** |
| Sachsen-Anhalt | No prosecutorial cybercrime Zentralstelle confirmed (StA Halle hosts the hate-crime unit) | [sta-hal](https://sta-hal.sachsen-anhalt.de/zustaendigkeit) | **[unverified]** |
| Schleswig-Holstein | StA Itzehoe, Schwerpunktabteilung Cybercrime | [schleswig-holstein.de](https://www.schleswig-holstein.de/DE/landesregierung/ministerien-behoerden/STA/Staatsanwaltschaften/Itzehoe/_documents/Staatsanwaltschaft_Itzehoe) | **[unverified]** |
| Thüringen | StA Mühlhausen, statewide IT-crime department | [staatsanwaltschaften.thueringen.de](https://staatsanwaltschaften.thueringen.de/die-thueringer-staatsanwaltschaften) | **[unverified]** |

No Land publishes a dedicated e-mail intake for citizen complaints at these units. A plain e-mail is formally possible (§ 158 needs no form), but courts and StAs tell citizens to use EGVP/MJP for electronic filings ([justiz.de](https://justiz.de/ervvoe/textordner_fuer_buerger/index.php)). **Build rule:** file at the reporter's local StA via MJP or letter, and address the Zentralstelle in the same filing as "zur Prüfung der Übernahme" when the cluster is large.

---

## 2. Russia and EU sanctions

### 2.1 Rules that apply to a German private individual

- **Reg. (EU) 269/2014, Art. 2:** freezes the funds and economic resources of persons listed in Annex I, and prohibits making funds or economic resources available to them, directly or indirectly. "Economic resources" are assets of every kind, tangible or intangible, that can be used to obtain funds, goods or services. Commission FAQ ([asset freezes](https://finance.ec.europa.eu/system/files/2023-07/faqs-sanctions-russia-assets-freezes_en.pdf)): IP rights can be economic resources (FAQ 24); labour and services count "if they enable the listed person to obtain funds, goods or services" (FAQ 27); entities owned or controlled by a listed person are caught (FAQ 1, 8).
- **Reg. (EU) 833/2014, Art. 5n** (consolidated 24.07.2026, [lawplayer](https://lawplayer.com/eu/article/32014R0833/art_5n)):
  - Para. 1 bans, among others, **(e) IT consultancy services** and **(i) managed security services** to the Government of Russia and to legal persons established in Russia.
  - **Para. 4: prior authorisation is required for "any service not covered by paragraphs 1 or 2" to the Government of Russia.**
  - The Commission FAQ on services ([PDF](https://finance.ec.europa.eu/system/files/2023-07/faqs-sanctions-russia-services-provision_en.pdf), as of 22.01.2026) defines IT consultancy by CPC (systems/software consulting, programming, maintenance; FAQ 8). It is silent on information exchange and threat intelligence. Pro bono provision is not exempt as such (FAQ 21, legal services); natural persons in Russia are outside the ban (FAQ 1).
- **Art. 5a(4) 833/2014:** bans transactions related to managing the Central Bank of Russia's reserves and assets ([FAQ](https://finance.ec.europa.eu/system/files/2023-10/faqs-sanctions-russia-central-bank_en.pdf)). Not relevant to an abuse report.
- **Enforcement:** violations are crimes under §§ 17, 18 AWG. Competent German authorities: Bundesbank (funds), BAFA (goods/services) **[confirm BAFA as the competent authority for Art. 5n(4) authorisations]**.
- **My reading (not confirmed by a court or FAQ):** a criminal complaint or a one-off abuse report is not a "service" in the sense of 833/2014 (EU law understands services as economic activity normally provided for remuneration, Art. 57 TFEU), and it gives nothing that can be turned into funds. A **regular, structured data feed** delivered to a Russian state body or to a Russian security firm moves toward a service (Art. 5n(1)(i)/(4)) and should be cleared with BAFA first.
- **Data protection:** sending personal data (victims' addresses, reporters' data) to Russia is a third-country transfer without adequacy (GDPR Chapter V). Send only perpetrator infrastructure (URLs, IPs, kit hashes) and Samuel's own data.

### 2.2 Per recipient

| Recipient | Listing status | (a) Criminal complaint / (b) free threat info | Verdict |
|---|---|---|---|
| MVD (incl. UBK) | Not on EU FSF; listed by Canada (2025) and Ukraine only ([OpenSanctions](https://www.opensanctions.org/entities/NK-n2YZuG9AwfzWKGoHegeo8W/)). Minister Kolokoltsev is individually listed **[EU listing of the person unverified]** | (a) complaint: not funds or a service → fine | **Allowed** |
| Prosecutor General's Office | Not checked individually **[unverified]** | (a) same | **Allowed** (re-check list) |
| Bank of Russia / FinCERT | Not in Annex I as far as found **[verify]**; Art. 5a(4) irrelevant | (a)/(b) one-off reports fine; a recurring feed possibly an Art. 5n(4) service | **Allowed** for single reports; feed only after BAFA query |
| Roskomnadzor | **Listed under Reg. 269/2014** (EU FSF since 2023; OJ L 2024/2455 entry) ([OpenSanctions](https://www.opensanctions.org/entities/NK-bzkRLUfwoJtjCp4rNwrRWz/)) | Blocking requests to a listed body; low economic value, but needless risk | **Don't** (FinCERT covers blocking) |
| Sberbank | **Listed**, Annex I 269/2014 since 21.07.2022 (Impl. Reg. 2022/1270; [T-102/23](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:62023TJ0102)); US full blocking (OFAC 50 % rule, [Treasury](https://home.treasury.gov/news/press-releases/jy0705)) | Reports to Sber's anti-fraud team about Sber-brand phishing benefit its customers, but they are economic resources to a listed bank | **Don't** (route Sber-brand sites via FinCERT) |
| BI.ZONE (LLC Bizon, INN 9701036178, OGRN 1167746317210) | **Listed** by the EU (FSF entry 2024-01-15, OJ L 2023/2875, "an entity that operates in the Russian IT sector"), CH, FR, BE, MC, UA ([OpenSanctions](https://www.opensanctions.org/entities/NK-J7H4qkyvbTRe7Tb6vAspfC/)). Formally no longer held by Sberbank (owners since 2022: UK "Bizon", MR Capital) | (b) free threat data to a firm that sells threat intel = an economic resource it can monetise | **Prohibited** |
| F6 (ex F.A.C.C.T., Group-IB's former Russian business) | Only Ukraine's NSDC lists the F.A.C.C.T. entities; no EU/OFAC listing found ([OpenSanctions](https://www.opensanctions.org/entities/NK-isgLFkxq5ey6eqsgWX3wBA/)) **[check the EU FSF and SDN by INN before contact]** | (b) one-way reports fine; no consultancy, no managed service, no contract | **Allowed** with limits |
| Group-IB (international, HQ Singapore, separate since 2023) | Not Russian; not sanctioned | Normal partner | **Allowed** |
| Kaspersky | Not EU-sanctioned. US: Entity List and 2024 sales ban; OFAC sanctioned 12 executives, not the company ([TechCrunch](https://techcrunch.com/2024/06/21/u-s-government-sanctions-kaspersky-executives)). BSI warning BSI-W 0004 of 15.03.2022 (now § 13 BSIG) is a product-use warning, not a contact ban ([BSI](https://www.bsi.bund.de/DE/Service-Navi/Presse/Pressemitteilungen/Presse2022/Presse-Archiv/220315_Kaspersky-Warnung.html)) | (b) fine; send to Kaspersky Labs GmbH (EU) or its public phishing/URL report channels | **Allowed** |

US law (OFAC) binds US persons and US-dollar transactions, not a German individual sending a mail. It matters only if phishing.support uses US providers whose terms forbid dealings with SDNs (e.g. a US mail provider relaying to sanctioned parties). Another reason to avoid BI.ZONE and Sber.

### 2.3 Russian intake mechanics

- **MVD electronic reception (мвд.рф/request_main):** since **23 May 2025** (MVD Order No. 200 of 04.04.2025) e-requests are accepted only from a confirmed ESIA (Gosuslugi) account, for Russian citizens, foreigners and stateless persons alike. The reply address must be in a Russian domain ([РБК](https://www.rbc.ru/rbcfreenews/682331469a79473fef68cd96), [Interfax](https://www.interfax.ru/russia/1025356), [77.мвд.рф](https://77.xn--b1aew.xn--p1ai/request_main)). A confirmed ESIA account for a foreigner needs Russian documents (SNILS) and in-person confirmation **[unverified for non-residents]**. **Result: no e-filing; send a signed paper letter.** The Prosecutor General's internet reception also requires ESIA (earlier doc).
- **FinCERT:** the CBR page ([RU](https://cbr.ru/information_security/fincert/), updated 17.02.2026) names the ASOI FinCERT platform as the main channel for **information-exchange participants**. fincert@cbr.ru and the duty phone +7 495 772-70-90 are **backup channels "only if the participant's portal is unreachable"**. Membership (info_fincert@cbr.ru, "Карточка участника") is open to financial-market players and companies working on information security in finance. A 2017 FinCERT deck said fincert@cbr.ru accepts only form-based submissions. Conclusion: a phishing report from a foreigner by mail is **not a recognised intake**; it may be acted on, but nothing obliges FinCERT to.
- **Bank of Russia public routes:** the internet reception requires Gosuslugi "in accordance with 59-FZ" ([cbr.ru/reception](https://cbr.ru/reception/)). The CBR says illegal financial actors can be reported "через Интернет-приемную … или анонимно" ([cbr.ru/inside](https://www.cbr.ru/inside/)); post to 107016 Moscow, ul. Neglinnaya 12, k. V ([cbr.ru](https://cbr.ru/Reception/TopicalMessage/Page/7914)). **Options:** (1) mail fincert@cbr.ru anyway, one report per Russian-brand cluster, in Russian, as information; (2) ask via info_fincert@cbr.ru whether a foreign non-profit researcher can join the information exchange (Art. 5n(4) risk: clear with BAFA first); (3) paper letter.

---

## 3. Qualified electronic signature without paying

### 3.1 Options today (December 2026)

| Option | Cost | Notes |
|---|---|---|
| sign-me (D-Trust/Bundesdruckerei) remote QES | Identification with the Personalausweis online function **free**; each QES 5 coins, 100 coins €34.90 (≈ €1.75/QES), no subscription ([digital-affin](https://www.digital-affin.de/blog/qualifizierte-elektronische-signatur-erstellen), [meetergo](https://meetergo.com/blog/qualifizierte-elektronische-signatur-anbieter)) | Cheapest German route; prices from third parties **[check sign-me's price page]** |
| FP-Sign (via D-Trust/Swisscom) | ≈ €1.50/QES | Paid |
| Skribble | 14-day trial, 20 QES; identification €22.50 (5 years) ([meetergo](https://meetergo.com/blog/qualifizierte-elektronische-signatur-kostenlos)) | Not free in practice; trial terms likely exclude systematic use |
| Personalausweis chip as QSCD | Planned years ago, never activated | Not available |
| **EUDI wallet "d-you"** | **Free** by law: eIDAS Art. 5a(5)(g) (Reg. 2024/1183), wallets must let natural persons sign with QES free of charge; Member States may restrict this to non-professional purposes | Launch **2 January 2027**; QES "perspektivisch", per reports "during 2027" ([BMDS](https://bmds.bund.de/themen/digitaler-staat/digitale-identitaeten/eudi-wallet), [kontrollfeld](https://www.kontrollfeld.de/en/articles/qes-smartphone-signaturschluessel/), BT-Drs. 21/7408) |

**Answer:** no free QES today. From 2027 the wallet should give Samuel free QES. Whether filing criminal complaints as phishing.support's operator counts as "non-professional" if Germany uses the restriction is **[open: check the DIdG text]**. As a private individual without commercial activity, Samuel likely qualifies.

### 3.2 Acceptance in Lithuania and Poland

- **eIDAS Art. 25(2):** a QES has the effect of a handwritten signature. **Art. 25(3):** a QES based on a qualified certificate issued in one Member State is recognised as a QES in all others. A German D-Trust QES is therefore legally a QES in LT and PL. Validation runs over the EU trusted lists.
- **Lithuania (police):** the police FAQ ([policija.lrv.lt](https://policija.lrv.lt/lt/dazniausiai-uzduodami-klausimai-1/prasymai-ir-pranesimai-policijai/), page body quoted via search, not rendered) asks for e-mailed reports to carry a QES. **Alternative:** "el. paštu galite atsiųsti prašymą, kuris būtų pasirašytas ranka, kartu pateikdami savo asmens tapatybės kortelės ar paso kopiją": a hand-signed request scanned and e-mailed with a copy of the ID card or passport. **That route is free.** Older sources even say unsigned reports must be accepted (victim-support info pack 2019).
- **Poland:** zawiadomienie o przestępstwie: under art. 304 kpk anyone may notify, orally or in writing. Prosecutors (e.g. PR Katowice) do not treat plain e-mail as a pismo; they expect a handwritten signature, a QES, or ePUAP (which needs a Polish trusted profile or a QES). An unsigned e-mail may be handled only as "information", which loses the art. 305 § 4 / 306 § 3 notice-and-complaint rights. A German QES satisfies the signature requirement by eIDAS. CJEU C-302/23 (17.10.2024) confirms that Member States may still prescribe the *channel* for procedural documents, so ask whether the prokuratura accepts a QES-signed PDF by e-mail. Otherwise post (Pingen, ~€1–3). **[unverified per prokuratura]**

### 3.3 Free signed channels without a QES

| Channel | Free? | Reaches | Legal effect |
|---|---|---|---|
| **Mein Justizpostfach (MJP)**, mjp.justiz.de | **Yes** ("kostenfreies Postfach", [justiz.de](https://justiz.de/ervvoe/textordner_fuer_buerger/index.php)); login with BundID set up via the Online-Ausweis (in Bavaria also BayernID) | Courts **and Staatsanwaltschaften** (EGVP inboxes; e.g. StA Essen since 13.10.2023, Brandenburg's StAs) | "Sicherer Übermittlungsweg", § 32a Abs. 4 Nr. 4 StPO: a simply signed PDF (typed name) replaces the QES (§ 32a Abs. 3); automatic receipt confirmation (§ 32a Abs. 5) |
| De-Mail | No new accounts; last provider (FP-DBS) shuts down 31.12.2026 | — | Dead |
| E-mail with scanned signature + ID copy | Yes | LT police (official alternative) | Accepted by LT; elsewhere a facsimile only |
| Letter (Pingen/LetterXpress) | ~€1–3 per letter | Everywhere | Handwritten signature only if physically signed |

MJP covers German prosecutors only, which is exactly the § 1 route. It has no API: it is a browser app behind a BundID login with the eID. Automating it through the Fabric browser agent would need Samuel's eID at each login (card + PIN, or the AusweisApp on the phone), so in practice it means one batch per session with Samuel present **[check MJP terms on automated use]**.

### 3.4 Automatic signing per item

- A natural person's QES needs signature-creation data under the signer's **sole control** (eIDAS Art. 26, Annex II; remote QES per CEN EN 419 241, SCAL2). Every key activation must be bound to the signer's own strong authentication. Remote-signature rules are now in eIDAS Art. 29a and Implementing Reg. (EU) 2025/2530 **[text not checked]**.
- Providers allow **batch signing** (one 2FA approval for a list of document hashes) **[per provider; D-Trust sign-me batch API terms unverified]**. Fully unattended per-item signing without Samuel's approval is a **qualified e-seal** (for legal persons), not a signature. Samuel has no legal person, and seals are paid.
- **Free: no.** Practical design: the approval click in the operator UI collects the day's filings, Samuel approves the batch once with sign-me (≈ €1.75 per document) or, from 2027, with the wallet (free; batch support **[unknown]**). For German StAs, MJP needs no QES at all.

---

## 4. What to build / decide

1. **Tatort argument:** in every German Strafanzeige, lead with attempted § 263/§ 263a and § 9 Abs. 1 Var. 4 (cite BT-Drs. 16/9160); § 269 as a supplement. Update `investigation-routes-all-ways.md` § 2.1 accordingly.
2. **Reporter intake fields:** channel, addressed-to-me yes/no, location in Germany, what was entered, money moved, Strafantrag yes/no, consent to be named as witness.
3. **Filing channel DE:** MJP from Samuel's BundID to the reporter's local StA (or StA München I for his own receipts), Zentralstelle named for takeover. Free, signed, with a receipt.
4. **Russia:** paper letters to MVD; one-off mails to FinCERT for Russian-brand clusters; F6/Kaspersky one-way reports allowed; **never BI.ZONE, Sber, Roskomnadzor**. Before any recurring feed to a Russian body, send a short query to BAFA (Art. 5n(4)).
5. **Signatures:** LT via scanned hand signature + ID copy (free). PL via sign-me QES (≈ €1.75) or letter. Switch to the d-you wallet QES once available in 2027.

## 5. Open items

- Court decision on § 269 Erfolgsort for received phishing messages; any OLG/BGH decision applying § 9 Abs. 1 Var. 4 to phishing.
- Postal addresses and current status of the Zentralstellen marked unverified (ST, BB, HB, MV, NI).
- EU FSF check of F6 entities by INN, of the Prosecutor General's Office, the Bank of Russia and Kolokoltsev.
- BAFA's view on free threat-information reports to Russian state bodies and companies (Art. 5n(1)(i), (4)).
- Whether foreigners can confirm an ESIA account remotely.
- sign-me price page and batch API; DIdG wallet QES scope ("non-professional"); MJP terms on automation.
- Whether Polish prokuratury accept a QES-signed PDF by e-mail.
