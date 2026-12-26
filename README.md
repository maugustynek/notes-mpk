# Notes MPK

Dziennik zaliczonych linii i przystanków komunikacji miejskiej w Krakowie.
Dane o liniach pochodzą z otwartych danych GTFS ZTP Kraków.

## Struktura

```
public/                 aplikacja (to, co widzi telefon)
  index.html            cała aplikacja
  sw.js                 działanie bez internetu
  manifest.webmanifest  instalacja na ekranie głównym
api/lines.js            /api/lines na Vercelu
netlify/functions/
  lines.mjs             /api/lines na Netlify
lib/handler.mjs         pobiera dane ZTP (tramwaje, autobusy MPK, Mobilis) i zwraca listę linii
lib/gtfs.mjs            przetwarzanie danych GTFS (bez zewnętrznych bibliotek)
vercel.json             konfiguracja Vercela
netlify.toml            konfiguracja Netlify
```

## Wdrożenie na Vercel (plan Hobby, darmowy)

1. Wgraj zawartość tego folderu do repozytorium na GitHubie.
2. Wejdź na vercel.com → **Sign Up** → plan **Hobby** → **Continue with GitHub**.
3. **Add New… → Project**. Jeśli repozytorium `notes-mpk` nie jest na liście, kliknij
   **Adjust GitHub App Permissions** i daj Vercelowi dostęp do tego repozytorium.
4. Przy `notes-mpk` kliknij **Import**. Framework Preset: **Other**, resztę zostaw bez zmian.
5. Kliknij **Deploy**. Po chwili dostaniesz adres w rodzaju `notes-mpk.vercel.app`.
Każda zmiana wrzucona na GitHuba wdroży się sama.

### Przeniesienie zapisów z Netlify
Telefon trzyma zapisy osobno dla każdego adresu strony, więc:
1. W starej aplikacji (Netlify): **Dane → Eksportuj**. Plik z kopią zapisze się w telefonie.
2. W nowej aplikacji (Vercel): zainstaluj ją, potem **Dane → Importuj** i wskaż ten plik.
3. Sprawdź, czy wszystko jest. Dopiero wtedy usuń projekt na Netlify.

## Wdrożenie na Netlify

Uwaga: przeciąganie folderu na stronę Netlify (Netlify Drop) wgrywa tylko pliki strony,
bez funkcji pobierającej dane. Użyj jednej z dwóch metod poniżej.

### Metoda A: przez GitHub (najwygodniejsza przy dalszym rozwoju)
1. Wrzuć zawartość tego folderu do nowego repozytorium na GitHubie.
2. W Netlify: **Add new project → Import an existing project → GitHub** i wybierz repozytorium.
3. Ustawienia zostaną odczytane z `netlify.toml`, wystarczy kliknąć **Deploy**.
Każda kolejna zmiana wrzucona na GitHuba wdroży się sama.

### Metoda B: z komputera przez Netlify CLI
Wymaga Node.js 18 lub nowszego.
```
cd notes-mpk
npx netlify-cli login
npx netlify-cli deploy --prod
```
Przy pierwszym uruchomieniu wybierz „Create & configure a new project”.
Katalog publikacji: `public` (podpowie się sam).

## Na telefonie
1. Otwórz adres strony z Netlify.
2. Dodaj ją do ekranu głównego (Safari: Udostępnij → Do ekranu początkowego;
   Chrome: menu → Dodaj do ekranu głównego).
3. W zakładce **Dane** kliknij **Pobierz linie**.

## Dane i kopia zapasowa
Zapisy są przechowywane tylko w pamięci przeglądarki na telefonie.
Eksport i import kopii znajdziesz w zakładce **Dane**.
