# Changelog

## 0.9.5

- **Deprecated.** Datapack ComputER has been merged into [Datapack TextER](https://marketplace.visualstudio.com/items?itemName=ddavid050a.datapack-texter) 1.1.0, which includes the same calculator.
  Install Datapack TextER and uninstall this extension. There will be no further updates.

## 0.9.4

First public release.

- Calculator for `context_float_provider` / `context_int_provider` JSON files: type plain math, get the JSON.
- `/compute` commands in `.mcfunction` files, including macro lines (`$compute …`, `$(name)`).
- Insert bar with every provider function; Storage / Score / Environment / Enchantment / Reference / Condition pills.
- Score and Storage autocompletion from your datapack (Spyglass-style).
- Implicit multiplication (`8/2(2)` = 2), saving only on Ctrl+S, ask to save on close.
- Opens in its own (maximized) window like Datapack TextER.
- English and Korean (`datapackComputer.language`: Auto / English / 한국어).
