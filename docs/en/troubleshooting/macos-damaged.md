# macOS Reports a Damaged App

macOS may report that SPlayer-Next is damaged or cannot be checked for malicious software. This is usually Gatekeeper blocking an unsigned application downloaded outside the Mac App Store, not file corruption.

## Remove the quarantine attribute

Open Terminal and run:

```bash
sudo xattr -rd com.apple.quarantine /Applications/SPlayer-Next.app
```

Enter your administrator password, then open the application again.

To remove all extended attributes instead:

```bash
sudo xattr -cr /Applications/SPlayer-Next.app
```

You can also Control-click the app in Finder, choose **Open**, and confirm. This may need to be repeated.

## Apple Silicon

On an M-series Mac, prefer the ARM64 package. The x64 build may require Rosetta 2:

```bash
softwareupdate --install-rosetta --agree-to-license
```

## If it still fails

Quit the application, back up its user data as described in the [upgrade guide](/en/upgrade), and replace the application in Applications with a fresh copy of the appropriate architecture from [GitHub Releases](https://github.com/ThisIsTeddyBear/SPlayer-Next/releases). If it still fails, collect diagnostic information using [Debug Mode and Errors](/en/troubleshooting/debug).
