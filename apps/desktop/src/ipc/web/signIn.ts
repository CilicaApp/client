/**
 * The server's sign-in page, for a browser whose session ended: the web backend goes there before
 * the notes open, and the editor's keys dialog offers it once they're open. It comes back to the
 * editor after.
 */

/** Where the browser goes to sign in, coming back to the editor after. */
export const SIGN_IN_PATH = "/signin?next=%2Fapp";

/** Sends the browser to the sign-in page, coming back here after. */
export function goSignIn(): void {
  location.replace(SIGN_IN_PATH);
}
