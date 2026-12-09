import type { Cli } from '../../cli'
import { i18n } from '../../i18n'
import { KEYBOX_REPO_URL } from '../../constant'

// The keybox repo is a third-party site. Inside the root manager's WebView every frame, iframes included,
// gets the root shell bridge (addJavascriptInterface reaches all frames), so the site opens in the browser;
// a keybox downloaded there is loaded with the keybox file picker.
export class KeyboxRepo {
  readonly #cli: Cli

  constructor(cli: Cli) {
    this.#cli = cli
  }

  show(): void {
    this.#cli.linkRedirect(`${KEYBOX_REPO_URL}/${i18n.lang}`)
  }
}
