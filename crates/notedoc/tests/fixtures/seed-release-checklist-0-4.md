# Release checklist 0.4

- [x] Bump the version in `tauri.conf.json`
- [x] Run the full test suite
- [ ] Notarise the macOS build
- [ ] Write the release notes
- [ ] Post in the beta channel

```bash
bun run build
xcrun notarytool submit Cilica.dmg --wait
```

Ship it once notarisation comes back clean.
