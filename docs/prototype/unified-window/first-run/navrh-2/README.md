# První spuštění, návrh 2: větvení po přihlášení (12. 12. 2026)

**Návrh: po přihlášení účtem Lazurio rozhoduje, co člověk smí. Host s jedinou vydanou Aplikací jde z odkazu v telefonu rovnou do ní, bez Prostředí, schvalování zařízení, Buddyho, GitHubu, instalace a Tailscale. Kdo nemá nic, dozví se to a může si zkopírovat žádost pro svého Admina. Kdo má Pracovní Prostředí, začíná v Chatu. Kdo má víc možností, vybírá jednou ze seznamu, kde u každé položky vidí, proč ji má.**

Zadání: Matějův směr z 12. 12. (vlákno 0b0ad2d0): „Usecase zákazník může používat vydanou Aplikaci Finance bez vlastního Prostředí, Tailscale i instalace Lazurio App vnímám jako klíčový.“ Podklad je [LZD-0070, Společné rozhraní webu a Lazurio App](https://github.com/LazurioDevelopment/mission-control-data/blob/v3/data/mission-control/reports/2026/12/LZD-0070-spolecne-rozhrani.md) (soukromý repozitář).

Jde jen o návrh. Data jsou smyšlená (Ukázková Organizace, Eva Malá, Aplikace Finance). Původní průchod P1–P5 v `../README.md` zůstává jako reference a nemění se. Nemění se ani schválené snímky 01–14.

## Kde co je

- **`web.html`** (nová stránka): web v telefonu a v prohlížeči, tedy vše, co nepotřebuje Lazurio App, a diagram větvení. Stavy jsou `?state=…`.
- **`../../index.html`** (okno Lazurio App): dva nové stavy `fr-g3` a `fr-g4`. Navíc úprava jen pro stavy prvního spuštění: v úzkém okně stojí Buddy a jeho věta nad polem pro zprávu (třída `fr-window`, schválené stavy ji nemají).

## Větvení (snímek `0-vetveni.png`)

Přihlášení účtem Lazurio (do ověření bez názvů Organizace a Aplikace) → ověření z Auth (členství, účinné role v Aplikacích, přidělená Prostředí podle Auth#291) → odkud člověk přišel: přímý odkaz do přidělené Aplikace, pozvánka ke členství, nebo obecný vstup.

| Větev                        | Kdo to je                                                  | Kam dojde                                                                                                                                                                                                                                                                               | Snímky                                                                                     |
| ---------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **G1, přímý odkaz**          | Host s přidělenou vydanou Aplikací, bez Prostředí          | Před přihlášením jen obecná výzva bez názvů. Po přihlášení a ověření role rovnou do Finance. V prototypu jde „Přihlásit se“ prokliknout na smyšlené Finance bez síťového volání a tlačítko Zpět prohlížeče vrátí výzvu.                                                                 | `G1-odkaz-telefon`, `G1-finance-telefon`                                                   |
| **G1, pozvánka ke členství** | Člověk s pozvánkou do Organizace                           | Stejná obecná výzva bez názvů. Po přihlášení ukáže použitý účet a vysvětlí, že pozvánka je jednorázová. Nabídne „Požádat o členství“, „Použít jiný účet“ nebo „Zrušit“. Žádost vznikne až výslovným kliknutím a jen jednou. Pak jen „čeká na vyřízení“ a sama přístup nedává (Auth B1). | `G1-pozvanka-telefon`, `G1-pozvanka-potvrzeni`, `G1-pozvanka-zruseno`, `G1-zadost-telefon` |
| **G1, obecný vstup**         | Host na počítači                                           | Jen povolené Aplikace s rolí.                                                                                                                                                                                                                                                           | `G1-aplikace-pocitac`                                                                      |
| **G2**                       | Účet ano, žádná Aplikace ani Prostředí                     | Řekne věcně, že zatím nemá přidělenou žádnou Aplikaci ani Prostředí. Nabídne obecnou žádost o přístup ke zkopírování pro Admina své Organizace. Nic neodesílá a adresáta nevymýšlí.                                                                                                     | `G2-bez-pristupu-telefon`                                                                  |
| **G3**                       | Jedno Pracovní Prostředí, bez Buddyho                      | Na počítači v Lazurio App rovnou Chat. Aplikace se otevřou tlačítkem **Aplikace** vpravo nahoře a návrat je do stejného vlákna. Telefon mimo síť Prostředí ukáže nejdřív, co jde otevřít hned. U Prostředí řekne, kde ho otevřít.                                                       | `G3-pracovni-pocitac`, `G3-telefon`                                                        |
| **G4**                       | Víc Prostředí i Aplikací, i ve dvou Organizacích, s Buddym | Jedna volba ve skupinách **Moje práce** a **Aplikace**, u každé položky důvod a Organizace. Zkoušeno s dlouhým názvem Organizace i Prostředí.                                                                                                                                           | `G4-volba-pocitac`, `G4-telefon`, `G4-uzke-okno`                                           |

**Zvlášť:**

- **E1, seznam Prostředí nejde načíst:** řekne jen, že se ho nepodařilo načíst, a nabídne „Zkusit znovu“. Aplikace ověřené samostatně zůstanou dostupné. Snímek `E1-seznam-nedostupny`.
- **E2, přístup skončil:** chráněný obsah se zavře a okno nabídne zbývající povolené cíle. Starý odkaz ani pozvánka přístup neobnoví. Okno netvrdí, kdo přístup odebral, protože zná jen výsledek. Snímek `E2-pristup-odebran`.

## Co se mění proti P1–P5

- **P1–P3 platí jen pro Prostředí.** Host s Aplikací (G1) krok „Schválení počítače“ nemá a Lazurio App nepotřebuje.
- **Buddy:** v G1, G2 a G3 není. V G4 je a v úzkém okně stojí nad polem pro zprávu, ne přes něj.
- **Volba v G4 vysvětluje důvod**, stejně jako ve společném rozhraní (Moje práce, Aplikace).

## Nejasné a k ověření (interní poznámky, na obrazovkách nejsou)

Výklad podkladu od vlákna 904e9170 (12. 12.):

- **Telefon a Prostředí (G3, G4):** telefon sám může být schváleným zařízením. Když je ve správné síti a člověk splňuje podmínky, otevře své povolené Pracovní i Týmové Prostředí přes HTTPS. Dnes jde přes Tailscale a web, cílově přes mobilní Lazurio App (T10). Platí 0245, cíl je LazurioDevelopment/mission-control-data#630, viz 0246 a 0247. G3 ukazuje běžný telefon mimo síť Prostředí. Věta „otevřete na schváleném zařízení připojeném k síti Organizace“ stojí jen u Prostředí, ke kterému má člověk oprávnění. G4 ukazuje telefon, který schválené zařízení v síti je. G1 žádné položky Prostředí nemá.
- **Co smí ukázat výzva před přihlášením (G1): nejasné.** „Pozvánka ukáže zamýšlený cíl“ neurčuje, kdy a jestli veřejně. Do vyjasnění s garanty přihlášení (LZD-0009, LZD-0015) návrh ukazuje jen obecnou výzvu k přihlášení. Názvy Aplikace a Organizace se ukážou po ověření příjemce a cíle, data až po ověření členství a role. Neplatný, odvolaný nebo přeposlaný odkaz nic dalšího neprozradí.
- **Potvrzení před žádostí je náš návrh UX, ne pravidlo Auth B1.** B1 říká, že pozvánka ke členství po přihlášení zakládá jen žádost, ne roli. Že člověk před podáním uvidí použitý účet a může zvolit jiný účet nebo zrušit, navrhujeme my, aby jednorázová pozvánka nepropadla omylem pod cizím účtem. Před potvrzením návrh neukazuje žádné údaje o cíli, které B1 nedokládá, a nepočítá s novým API.
- **Přímý odkaz a pozvánka ke členství jsou dvě různé věci.** Pozvánka ke členství podle návrhu Auth B1 (`docs/members-without-github.md`) po přihlášení zakládá jen žádost, ne roli. Přímý návrat do Aplikace (G1) platí pro člověka, který už platnou roli má.
- **E1:** jestli se seznam načte znovu sám a jak často, je otevřené. Obrazovka proto nabízí jen „Zkusit znovu“.
- **E2:** obrazovka zná jen výsledek (přístup skončil), ne kdo ho ukončil.
- **G2:** adresáta žádosti okno nezná, proto je žádost obecná a jen ke zkopírování.

## Ověřeno (opravné kolo 12. 12., 23:3xZ)

- **Pozvánka ke členství (úprava 13. 12., 00:1xZ):** v Chromiu na šířce 360 px: po přihlášení se ukáže použitý účet a žádné údaje o cíli. „Použít jiný účet“, „Zrušit“ i Zpět nepodají nic (počítadlo simulace 0). „Požádat o členství“ podá právě jednu žádost a Zpět pak už druhé tlačítko nenabídne (počítadlo 1). Přímý odkaz vede dál rovnou do Finance. Mimo místní soubor nevznikl žádný požadavek kromě písem. Úzký telefon 320 px se zalomí bez oříznutí.
- **Proklik a návrat:** v Chromiu `G1-odkaz-telefon` → „Přihlásit se“ → Finance, a Zpět prohlížeče vrátí výzvu. Stejně `G1-pozvanka-telefon` → zapsaná žádost → Zpět. Mimo místní soubor nevznikl žádný požadavek kromě písem (skript `clickback.mjs` mimo repozitář).
- **Vykreslení:** Chromium přes `tezka-kontrola`, `reducedMotion: reduce`, `cs-CZ`, @2x. Telefon 390×844, počítač v prohlížeči 1280×800, okno Lazurio App 1440×900, úzké okno 680×860. Žádný snímek nepřetéká do strany.
- **Úzké okno, dlouhé názvy a víc Organizací:** `G4-uzke-okno.png` a `G4-telefon.png` s druhou Organizací s dlouhým názvem a dlouhým názvem Prostředí. Text se zalomí a nic se neořízne. Buddy stojí nad polem pro zprávu a nic nezakrývá (`P4-uzke-okno-buddy.png`).
- **Schválené snímky se nezměnily:** 01, 05, 13, 14, P1 a P4 vykreslené z této větve jsou pixel po pixelu shodné s uloženými PNG. Celá sada 01–14 a P1–P5 byla shodná už v předchozím kole a tohle kolo mění jen stavy `fr-g3`, `fr-g4` a `web.html`.
- **Formát:** `vp fmt --check` na celém repozitáři prošel.
- **Neověřeno na skutečném telefonu:** dotyk, klávesnice, výřez displeje ani zoom polí.
