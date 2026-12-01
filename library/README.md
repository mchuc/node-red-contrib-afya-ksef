Polish KSeF e-invoices to SMS every 2 hours: each new sales and purchase invoice with amount, bank account, due date and KSeF number.

![Invoice page made by the KSeF node – fictional data](https://raw.githubusercontent.com/mchuc/node-red-contrib-afya-ksef/main/docs/page.png)

Every 2 hours between 8:00 and 20:00 the flow asks **KSeF** (Krajowy System e-Faktur, the Polish National e-Invoice System)
for this month's invoices. Each **new sales invoice** (revenue) and each **new purchase invoice** (cost) goes out as an SMS –
amount, company, bank account, due date and **KSeF number**. The same node serves a web page with both journals, money
tiles (received / waiting for, paid / to pay, operating profit) and **transfer cards** – account, amount, title and
KSeF number each with a *copy* button, a big due date and a red *PO TERMINIE* (overdue) badge.

![Transfer cards – fictional data](https://raw.githubusercontent.com/mchuc/node-red-contrib-afya-ksef/main/docs/transfers.png)

### Nodes

- [node-red-contrib-afya-ksef](https://flows.nodered.org/node/node-red-contrib-afya-ksef) – KSeF API 2.0, login with a KSeF token or certificate
- [node-red-contrib-afya-week-calendar](https://flows.nodered.org/node/node-red-contrib-afya-week-calendar) – the 8–20 schedule with a 2 h tick
  (or use an *inject* node with cron `0 8-20/2 * * *`)

### Set up

1. **KSeF – my company** – company NIP and a page password. The **vault** is the only way: nothing secret goes into Node-RED.
2. **SMS to phone** – `NUMBER` (48 + 9 digits) and `GATEWAY` (your SMS gateway URL). One function = one phone; copy it for more people.
3. **SMS gateway** – your gateway token in the `X-SMS-Token` header.
4. Deploy, open `http://<node-red>:1880/afya/ksef` and **create the vault**: paste a KSeF token with only
   *przeglądanie faktur* (recommended) – or upload `.crt` + `.key` – optionally the bank account you pay from, and choose a vault password.
   Invoices saved on disk are encrypted with a key kept in the vault.
5. The first check only remembers the invoices – SMS messages start with the second one. **test SMS** sends the newest invoices at once.

After every Node-RED restart the vault is locked: the node does not ask KSeF and **vault locked?** sends one SMS
("open the page and enter the vault password"). On the page you can also get a KSeF certificate whose private key is
generated in the vault and never leaves it, and a transfer file (XML / CSV / Excel) from the ticked invoices –
a draft that whoever approves the transfers in the bank must check.

How it works: the KSeF node puts the SMS texts in `msg.payload.tekstPrzychody` (revenue) and `msg.payload.tekstKoszty` (costs);
**new revenue? / new cost?** let through only non-empty ones, **SMS revenue / SMS cost** move the text to `msg.payload`.
One check = 4 KSeF queries (KSeF allows 20 per hour). Invoice page: `http://<node-red>:1880/afya/ksef`.

---

### Po polsku

Co 2 godziny (8–20) przepływ pyta **KSeF** o faktury bieżącego miesiąca i wysyła SMS o każdej **nowej fakturze sprzedaży**
(przychód) i **zakupu** (koszt): kwota, kontrahent, konto, termin płatności i **numer KSeF**. Ten sam węzeł daje stronę
z dziennikiem przychodów i kosztów, kaflami pieniędzy i kartami **Do przelewu** (wszystko do skopiowania).

Ustaw: NIP i hasło strony w węźle **KSeF – my company** (sejf jest obowiązkowy), `NUMBER` i `GATEWAY` w funkcji
**SMS to phone**, token bramki w węźle **SMS gateway**. Wdróż, otwórz stronę i **utwórz sejf**: wklej token KSeF tylko
z *przeglądaniem faktur* (zalecane) i ustaw hasło do sejfu – po restarcie strona o nie zapyta, a do tego czasu
przychodzi jeden SMS. Pierwsze sprawdzenie tylko zapamiętuje faktury.

Part of [dobry.doctor](https://dobry.doctor/) · screenshots show fictional data.
