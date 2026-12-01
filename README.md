# node-red-contrib-afya-ksef

[![license: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

Node-RED node for **KSeF** (Krajowy System e-Faktur – the Polish National e-Invoice System, API 2.0):
it reads this month's invoices – **sales = revenue** and **purchases = costs** – tells you **which invoices
are new**, with their **KSeF numbers**, and gives a ready SMS text. An optional web page shows both journals with
totals and a **“Do przelewu”** list with the bank accounts of your suppliers – every number has a **copy** button.
Log in with a **KSeF token** or a **KSeF certificate** (`.crt` + `.key`). No dependencies.

**[English](#english) · [Polski](#polski)** · part of [dobry.doctor](https://dobry.doctor/)

![Invoice page – fictional data](https://raw.githubusercontent.com/mchuc/node-red-contrib-afya-ksef/main/docs/page.png)


---

## English

```
[inject every 1 h] → [ksef invoices] ─┬─► [switch: payload.tekstPrzychody not empty] → [SMS: new revenue]
                                      └─► [switch: payload.tekstKoszty not empty]    → [SMS: new cost]
```

Example SMS (Polish, as it goes to Polish users):

```
Przychód 1 234,50 zł netto – Firma Pacjenta S.A., FV FV/12/11/2026, KSeF 1111111111-20261103-0100000000AA-01
Koszt 5 068,22 zł – Hurtownia Medyczna Sp. z o.o., termin 16.11.2026, FV HM/77/2026, KSeF 5555555555-20261102-0200000000CC-03
```

**Flow library:** [`library/flow.json`](library/flow.json) – afya-week-calendar every 2 h (8–20) → KSeF → revenue and cost SMS → HTTP SMS gateway ([description](library/README.md)).

### Install

Requires Node.js ≥ 18.17 and Node-RED ≥ 3.

```bash
cd ~/.node-red
npm install node-red-contrib-afya-ksef
# or straight from GitHub:
npm install github:mchuc/node-red-contrib-afya-ksef
```

Restart Node-RED. The node **ksef invoices** appears in the **AFYA** palette group.

### Log in to KSeF

| Method | What you need |
|---|---|
| **KSeF token** | Generate it in *Aplikacja Podatnika KSeF* → *Tokeny*. Reading invoices needs only the permission *przeglądanie faktur* (`InvoiceRead`). The node encrypts `token|timestamp` with the Ministry's public key (RSA-OAEP SHA-256), as KSeF requires. |
| **KSeF certificate** | A certificate of type *Uwierzytelnianie* from *Aplikacja Podatnika KSeF*: the `.crt` file, the `.key` file and the password you set for the key. Upload both files in the edit dialog. The node signs the KSeF login request (`AuthTokenRequest`, XAdES-BES, RSA or EC) itself. |

Both are stored as Node-RED *credentials* and never exported with the flow. The access token is refreshed with
the refresh token, so a full login happens only about once a week.
A `.p12` / `.pfx` file has to be split first:
`openssl pkcs12 -in cert.p12 -clcerts -nokeys -out cert.crt` and `openssl pkcs12 -in cert.p12 -nocerts -out cert.key`.

### Configuration

| Field | Description |
|---|---|
| Labels | Language of the edit dialog: *system language* (Polish for a Polish system, English otherwise), *English* or *Polski*. Only the descriptions change. |
| Environment | *Production* (real invoices), *Demo* or *Test*. |
| Company NIP | The company the invoices belong to (login context). Checked against the NIP checksum. |
| Log in with | *KSeF token* or *KSeF certificate* (see above). *Identify by*: certificate subject (NIP/PESEL) or certificate fingerprint. |
| Amounts | *net*, *gross* or *both* (net, VAT, gross) – in the tables, totals and `%kwota%`. |
| Month by | *issue date* – an invoice belongs to the month it was issued in; *date received in KSeF* – the month the KSeF number was given (for costs, this is the legal date of receipt). |
| Also check the previous month | On (default): invoices dated last month that arrive late are caught too. |
| Send info about a new sales / purchase invoice | Texts in `payload.tekstPrzychody` and `payload.tekstKoszty`, each with its own template. |
| Without Polish letters | ą→a, ł→l and typographic dashes/quotes → ASCII, so one SMS holds 160 instead of 70 characters. |
| Append the month totals | Adds `\| 11.2026: przychody …, koszty …, wynik …` to every line. |
| Transfers | Reads the bank account, due date, payment form, split payment (MPP) and “paid” flag from each purchase invoice XML (once per invoice). *Transfer amount*: gross (or *do zapłaty* from the invoice) or net. *Copied amount*: `1518.44` (dot) or `1518,44` (comma). |
| Invoice page | Page path, title, password and/or access token (see below). |
| Variable | Optional: the last `msg.payload` also in a **global** or **flow** context variable. |

Placeholders: `%kwota%` `%netto%` `%vat%` `%brutto%` `%kontrahent%` `%nip%` `%numer%` `%ksef%` `%data%` `%typ%`
`%waluta%` `%miesiac%` `%suma%` `%firma%`, and for purchase invoices `%platnosc%` (account, due date, ⚠ different amount in the notes) `%przelew%` (transfer amount) `%konto%` `%termin%`.

Defaults: `Przychód %kwota% – %kontrahent%, FV %numer%, KSeF %ksef%` and `Koszt %kwota% – %kontrahent%, FV %numer%, %platnosc%, KSeF %ksef%`.

### KSeF limits

KSeF allows **20 invoice-list queries per hour** per company. One check makes 2 queries per month (sales +
purchases) – 4 with the previous month – so **inject every hour** (never more often than every 15 minutes).
After `429 Too Many Requests` the node waits as long as KSeF asks and does not call KSeF in between.
Invoice XML downloads (for the transfer data) have their own limit of 64 per hour; the node downloads at most 12
per check, new invoices first, and every invoice only once.

### Invoice page

With *Show a web page* the node serves `http://<node-red>:1880/afya/ksef` (under `httpNodeRoot`):

* a big status bar: **when KSeF was checked** and **whether the login worked** (green), the error (red) or a warning
  after 3 hours without a check – so you know the system works,
* company and NIP, tiles: **revenue** (received / waiting for), **costs** (paid / to pay) and **operating profit** –
  current (received − paid) and expected (all revenue − all costs), net, gross or both,
* two tables like a journal – **Przychody** (sales) and **Koszty** (purchases): issue date, **due date**,
  invoice number, counterparty with NIP (purchases: also the **bank account** with *kopiuj*), **KSeF number** with
  a *kopiuj* (copy) button, amounts and a total row; **sort by issue date or by due date**,
* a **round tick** in every row – costs: *paid*, revenue: *received*; click it on the page, it is saved in Node-RED
  (separate file, survives restarts), click again to undo; invoices marked as paid in their XML are ticked for good.
  Paid costs and received revenue fold under a **Zapłacone / Otrzymane** bar in the tables and under a
  **Pokaż zapłacone** button in the transfer list – only what is still open stays in view; the *Data wyst.* and
  *Termin* headers sort,
* **open invoices from earlier months carry over**: unreceived revenue and **unpaid costs** stay at the very top
  (*Nieotrzymane / Niezapłacone z poprzednich miesięcy*) until you tick them; unpaid costs also stay among the transfer
  cards (with a *z listopada 2026* badge) and the tiles show them in a separate *z poprzednich miesięcy* line,
* **settlement on the invoice** (`Rozliczenie` – e.g. an instalment for a phone, housing-community charges): the amount
  to pay is the invoice's *DoZaplaty*, not its gross value – the transfer card says *Do zapłaty* with
  "faktura … + obciążenia … = …", the table shows a *do zapłaty* badge, the SMS says it. In the tiles *paid / to pay*
  are transfers (with the settlement), while **costs and operating profit stay at the invoice value** – a lease
  invoice for 90,08 zł interest with a 3 221,52 zł capital instalment is a 90,08 zł cost and a 3 311,60 zł transfer;
  an overpayment (*DoRozliczenia*) means nothing to pay,
* **PDF** and **XML** for every invoice: *PDF* opens a readable invoice (parties, items with **net, VAT and gross**,
  VAT summary with gross per rate, settlement,
  payment, notes, attachment, KSeF verification link) with *Save PDF / print*; amounts in payment notes are
  highlighted. *XML* shows / downloads the KSeF file. Downloaded XML is **cached for 30 days**,
* **⚠ different amount in the notes** – when a note on the invoice (additional description, payment description,
  attachment) mentions an amount to pay that is not the invoice amount, the row and the transfer card warn you,
* **Do przelewu** under the costs – big cards, 2 per row: issue date, a **big due date** with a badge (red **PO TERMINIE ·
  N days**, *pay today*, *tomorrow*, *in N days*, *paid*), then amount, title, KSeF number and account. Ticking paid
  happens in place – the card turns grey, nothing reloads or jumps; each card lists the recipient, **bank account**, **amount**, **title** (invoice number), each with a
  *kopiuj* button; due date (overdue in red), paid invoices dimmed, split payment (MPP) with the VAT amount,
  factor account, payment link; a wrong account checksum is flagged,
* clicking an amount in the tables copies it as `1518.44` (or `1518,44`),
* arrows switch between the stored months (up to 13), badges for new invoices (last 48 h) and corrections,
* works on a phone and in dark mode, refreshes itself every 15 minutes.

Copying works over plain `http://` in the local network too (where the browser blocks the clipboard API). At the bottom: the dobry.doctor logo and link and the author's ORCID iD.

Access – exactly like the Librus page: a **password** (login form, `HttpOnly` cookie for 30 days, changing the
password logs everyone out) and/or an **access token** (`…/afya/ksef?token=…`, no login – keep the link like a
password). Without either the page stays off; 10 wrong tries in 15 minutes block the address for a while.
Put the page behind HTTPS / VPN when it is reachable from the internet – it shows financial data.

### Output (`msg.payload`)

| Field | Meaning |
|---|---|
| `ok` | `true` – read successfully; on error `{ ok: false, czas, blad, status }` |
| `nowe`, `nowePrzychody`, `noweKoszty` | invoices that were not there at the previous check |
| `tekstPrzychody`, `tekstKoszty`, `tekst` | ready SMS texts; empty when nothing is new |
| `przychody`, `koszty` | this month's journal: `ksef` (KSeF number), `numer` (invoice number), `data`, `otrzymana`, `kontrahent`, `nipKontrahenta`, `netto`, `vat`, `brutto`, `vatPln`, `waluta`, `typ`, `korekta`, `miesiac`; costs also `platnosc` (`konta`, `termin`, `forma`, `zaplacono`, `mpp`, …) |
| `sumy` | `{ przychody: { PLN: { ile, netto, vat, brutto } }, koszty: {…}, wynik: {…} }` |
| `rozliczenie` | per currency (`{ netto, vat, brutto }`): `otrzymano`, `czekamy`, `wydano`, `doWydania` – money (transfers, with settlements from the invoices); `przychody`, `koszty`, `zyskObecny`, `zyskOczekiwany` – invoice values; `rozliczenia` (`{ przychody, koszty }`) – what settlements add to the transfers |
| `miesiace` | the checked months with their journals and totals |
| `firma`, `nip`, `miesiac`, `srodowisko`, `kwoty`, `typDaty` | context of the check |
| `pierwszyOdczyt` | `true` on the very first check – invoices are only remembered |
| `zapytan`, `pobranoFaktur` | KSeF queries made, invoice XML files downloaded |
| `koszty[].zaplacona`, `oznaczonaZaplacona` | paid (from the XML or ticked on the page) and when it was ticked |
| `koszty[].platnosc.uwagi`, `kwotyWUwagach` | notes from the invoice and the amounts mentioned in payment notes |
| `certyfikat` | with certificate login: subject, validity, fingerprint |

### SMS test

Send `msg.test = true`: when nothing is new, the latest sales and purchase invoice are reported as new.

### Tests

```bash
npm install
npm test
```

The tests run against a fake KSeF that checks what KSeF checks: the RSA-OAEP encrypted token, the XAdES
signature (verified with `xml-crypto` for RSA and by hand for ECDSA), Bearer tokens, the query filters and the
invoice XML.

### Credits

Based on the official KSeF API 2.0 documentation ([CIRFMF/ksef-docs](https://github.com/CIRFMF/ksef-docs)) and
the Ministry's C# client (XAdES signature layout). Unofficial – not affiliated with the Ministry of Finance.
Marcin Chuć · MIT · [dobry.doctor](https://dobry.doctor/)

---

## Polski

Węzeł Node-RED do **KSeF** (Krajowy System e-Faktur, API 2.0): czyta faktury bieżącego miesiąca (i poprzedniego)
– **sprzedaż = przychody**, **zakupy = koszty** – i podaje, **które faktury są nowe**, z **numerami KSeF**.
Gotowy tekst SMS, a do tego strona z dwiema tabelami jak w dzienniku i listą **Do przelewu** z kontami
dostawców – każdy numer z przyciskiem **kopiuj**. Logowanie **tokenem KSeF** albo **certyfikatem KSeF**.

### Instalacja

```bash
cd ~/.node-red
npm install node-red-contrib-afya-ksef
# albo prosto z GitHuba:
npm install github:mchuc/node-red-contrib-afya-ksef
```

W Dockerze (`nodered`, katalog `/data`): `docker exec -it nodered sh -c "cd /data && npm install node-red-contrib-afya-ksef"`
i restart kontenera. Węzeł **ksef invoices** jest w grupie **AFYA**.

### Logowanie do KSeF

* **Token KSeF** – w *Aplikacji Podatnika KSeF* → *Tokeny*; do odczytu faktur wystarczy uprawnienie
  *przeglądanie faktur*. Tokeny mają działać także po 2026 r.
* **Certyfikat KSeF** typu *Uwierzytelnianie* – pliki `.crt` i `.key` z Aplikacji Podatnika i hasło klucza.
  Wgrywasz oba pliki w oknie konfiguracji; węzeł sam podpisuje żądanie logowania (XAdES).

Token, certyfikat, klucz i hasła są zapisywane jako dane uwierzytelniające Node-RED – nie trafiają do eksportu flow.

### Konfiguracja

* **Kwoty**: netto, brutto albo oba (netto, VAT, brutto) – w tabelach, sumach i `%kwota%`.
* **Miesiąc wg**: daty wystawienia albo daty otrzymania w KSeF (nadania numeru – dla kosztów to data otrzymania faktury).
* **Sprawdzaj też poprzedni miesiąc** – łapie faktury z poprzedniego miesiąca, które przyszły później.
* **Nowy przychód / nowy koszt** – osobne szablony SMS: `payload.tekstPrzychody`, `payload.tekstKoszty`
  (oba razem w `payload.tekst`).
* **Przelewy** – z XML faktur zakupu: konto, bank, termin, forma płatności, split payment, „zapłacono”.
  **Kwota przelewu**: brutto (albo „do zapłaty” z faktury) lub netto. **Kopiowana kwota**: z kropką `1518.44`
  albo z przecinkiem `1518,44`.

Pola w szablonach: `%kwota%` `%netto%` `%vat%` `%brutto%` `%kontrahent%` `%nip%` `%numer%` `%ksef%` `%data%` `%typ%`
`%waluta%` `%miesiac%` `%suma%` `%firma%`, a dla kosztów także `%platnosc%` (konto, termin, ⚠ inna kwota w opisie) `%przelew%` `%konto%` `%termin%`.

### Limity KSeF

KSeF pozwala na **20 zapytań o listę faktur na godzinę**. Jedno sprawdzenie to 2 zapytania na miesiąc (4 z poprzednim
miesiącem) – **inject co godzinę**, najczęściej co 15 minut. Po `429` węzeł czeka tyle, ile każe KSeF.
XML faktur (dane do przelewu): najwyżej 12 przy jednym sprawdzeniu, każda faktura tylko raz.

### Strona z fakturami

`http://<node-red>:1880/afya/ksef` – duży pasek **kiedy sprawdzono KSeF i czy logowanie się udało** (zielony / czerwony,
ostrzeżenie po 3 godz. bez sprawdzenia), kafle **przychody** (otrzymano / czekamy), **koszty** (wydano / do wydania)
i **zysk operacyjny** – obecny (otrzymano − wydano) i oczekiwany (przychody − koszty), tabele **Przychody** i **Koszty**
(data wystawienia, **termin płatności**, numer faktury z linkami **PDF** i **XML**, kontrahent z NIP-em – w kosztach
też **konto z przyciskiem kopiuj** – **numer KSeF z przyciskiem kopiuj**, kwoty, wiersz „Razem”), **sortowanie po dacie
wystawienia albo terminie płatności** (też klikając nagłówki „Data wyst.” / „Termin”), **odhaczanie kółkiem** – koszty „zapłacona”, przychody „otrzymana” (zapisywane
w Node-RED) i pod nimi
**Do przelewu**: odbiorca, **konto**, **kwota**, **tytuł**, **numer KSeF** (także „tytuł + nr KSeF”) – wszystko z przyciskiem
*kopiuj*; karty po 2 w rzędzie z dużym terminem płatności i znaczkiem (czerwone **PO TERMINIE · N dni**, „zapłać dziś”,
„jutro”, „za N dni”); odhaczenie działa w miejscu – karta szarzeje, strona się nie przeładowuje; zapłacone zjeżdżają pod
kreskę przy następnym otwarciu; termin (po terminie na
czerwono), zapłacone wyszarzone, split payment z kwotą VAT, konto faktora. Kliknięcie kwoty w tabeli kopiuje ją jako
`1518.44`. Kopiowanie działa też przez zwykłe `http://` w sieci lokalnej. Strzałki – poprzednie miesiące (do 13).
Zapłacone koszty i otrzymane przychody chowają się pod paskiem **Zapłacone / Otrzymane** (w tabelach) i pod przyciskiem
**Pokaż zapłacone** (w przelewach) – na wierzchu zostaje tylko to, co otwarte. **Otwarte faktury z poprzednich
miesięcy przechodzą na bieżący**: nieotrzymane przychody i **niezapłacone koszty** są na samej górze strony, dopóki ich
nie odhaczysz; niezapłacone koszty są też w kartach przelewów (ze znaczkiem „z listopada 2026”), a kafle pokazują je
w osobnym wierszu „z poprzednich miesięcy” (sumy miesiąca i zysk się nie zmieniają).

**Rozliczenie na fakturze** (`Rozliczenie` – np. rata za telefon, opłaty wspólnoty): do przelewu idzie kwota
**do zapłaty** z faktury, a nie samo brutto – karta pokazuje „faktura … + obciążenia … = …”, w tabeli jest znaczek
„do zapłaty”, SMS też to mówi. W kaflach „wydano / do wydania” to przelewy (z rozliczeniem), a **koszty i zysk
operacyjny – z wartości faktur**: faktura leasingowa na 90,08 zł odsetek z ratą kapitałową 3 221,52 zł to 90,08 zł
kosztu i 3 311,60 zł przelewu. Nadpłata „do rozliczenia” = nic do zapłaty.

Na dole strony: logo i link dobry.doctor oraz ORCID autora.

**PDF** otwiera czytelną fakturę (strony, pozycje z **netto, VAT i brutto**, podsumowanie z brutto dla każdej stawki, rozliczenie, płatność, **uwagi i załącznik**, link weryfikacyjny
KSeF) z przyciskiem *Zapisz PDF / drukuj*; kwoty w uwagach o płatności są podświetlone, a gdy w opisie jest **inna kwota
niż na fakturze** – ostrzeżenie ⚠ w tabeli, w karcie przelewu i w SMS-ie. **XML** pokazuje / pobiera plik z KSeF.
Pobrany XML jest trzymany **30 dni** (`~/.node-red/afya-ksef/<id-węzła>-xml/`), potem pobierany od nowa.

![Transfer cards – fictional data](https://raw.githubusercontent.com/mchuc/node-red-contrib-afya-ksef/main/docs/transfers.png)

Dostęp jak w Librusie: **hasło** (logowanie na 30 dni) i/lub **token** w linku `?token=…`; bez nich strona jest
wyłączona, 10 błędnych prób w 15 minut blokuje adres na chwilę. Wystawiając stronę do internetu – tylko przez HTTPS / VPN.

### Przykład

**Menu → Import → Examples → node-red-contrib-afya-ksef → ksef-sms**: co godzinę 7–21, nowy przychód i nowy koszt
osobnymi SMS-ami (przychody do właściciela, koszty do właściciela i księgowej), bramka SMS po HTTP z tokenem
w nagłówku, cały wynik do MQTT `afya/ksef/dane`. Pierwsze sprawdzenie tylko zapamiętuje faktury.

Biblioteka przepływów Node-RED: [`library/flow.json`](library/flow.json) – harmonogram afya-week-calendar co 2 h (8–20) → KSeF → SMS o przychodzie i koszcie → bramka SMS po HTTP ([opis](library/README.md)).

### Testy

`npm install && npm test` – testy na atrapie KSeF, która sprawdza szyfrowanie tokenu, podpis XAdES (RSA i EC),
tokeny Bearer, filtry zapytań i XML faktur.

<small>Marcin Chuć · MIT · [dobry.doctor](https://dobry.doctor/) · nieoficjalne, niezwiązane z Ministerstwem Finansów</small>
