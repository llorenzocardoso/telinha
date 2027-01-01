# Telinha para Android

Um app pequeno que abre a versão web e faz o que o navegador do celular não consegue: capturar a tela. A sala, a interface e a sinalização são as mesmas da web; a captura e o envio rodam em Kotlin com os mesmos comandos `native_share_*` do app de Windows (`src/lib/nativeBridge.ts`).

- Compilar: `./gradlew :app:assembleDebug` (JDK 21 e Android SDK 36).
- Com o servidor de desenvolvimento: `-PwebUrl=http://127.0.0.1:1420`, com `adb reverse tcp:1420 tcp:1420` e `adb reverse tcp:3001 tcp:3001`.
- Teste no emulador: `node scripts/android-smoke.mjs <apk>` (roda no workflow **Android**).
- Versão para publicar: precisa de `android/keystore.properties` com `storeFile`, `storePassword`, `keyAlias` e `keyPassword`. Esse arquivo e a chave ficam fora do git.
