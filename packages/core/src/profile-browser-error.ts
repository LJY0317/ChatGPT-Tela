import { CliRefusalError } from "./cli-refusal-error";

/** The same persistent browser profile is owned by another Electron process. */
export class ProfileBrowserInUseError extends CliRefusalError {
  static readonly exitCode = 73;

  constructor(message = "This Web profile is already in use. Close its login setup or disconnect its Work profile before trying again.") {
    super(message);
    this.name = "ProfileBrowserInUseError";
  }
}
