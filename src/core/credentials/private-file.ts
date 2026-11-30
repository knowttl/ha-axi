import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { AxiError, errnoCode } from "./errors.ts";

export type Acl = { restrict(path: string, directory: boolean): void; verify(path: string): boolean };
export type FileKind = "config" | "secret";
export type Protection = "windows-dacl-verified" | "posix-owner-and-mode";

const RESTRICT =
  "$ErrorActionPreference='Stop'; $path=$env:HA_AXI_ACL_PATH; $directory=$env:HA_AXI_ACL_KIND -eq 'directory'; " +
  "$acl=if ($directory) { [System.Security.AccessControl.DirectorySecurity]::new() } else { [System.Security.AccessControl.FileSecurity]::new() }; " +
  "$acl.SetAccessRuleProtection($true,$false); $user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; " +
  "$inherit=if ($directory) { [System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' } else { [System.Security.AccessControl.InheritanceFlags]::None }; " +
  "foreach ($sid in @($user,[System.Security.Principal.SecurityIdentifier]::new('S-1-5-18'),[System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))) { " +
  "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl',$inherit,'None','Allow')) }; " +
  "$item=if ($directory) { [System.IO.DirectoryInfo]::new($path) } else { [System.IO.FileInfo]::new($path) }; $item.SetAccessControl($acl)";

const VERIFY =
  "$ErrorActionPreference='Stop'; $acl=Get-Acl -LiteralPath $env:HA_AXI_ACL_PATH; " +
  "$allowed=@([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544'); " +
  "$rules=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])); " +
  "$foreign=@($rules | Where-Object { $_.AccessControlType -ne 'Allow' -or $allowed -notcontains $_.IdentityReference.Value }); " +
  "if ($acl.AreAccessRulesProtected -and $rules.Count -gt 0 -and $foreign.Count -eq 0) { 'protected' } else { 'unprotected' }";

function powershell(script: string, path: string, kind: string): string {
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, HA_AXI_ACL_PATH: path, HA_AXI_ACL_KIND: kind } },
  );
}

export const windowsAcl: Acl = {
  restrict(path, directory) {
    powershell(RESTRICT, path, directory ? "directory" : "file");
  },
  verify(path) {
    return powershell(VERIFY, path, "file").trim() === "protected";
  },
};

const pause = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

export class PrivateFiles {
  readonly #platform: NodeJS.Platform;
  readonly #acl: Acl;

  constructor(platform: NodeJS.Platform = process.platform, acl: Acl = windowsAcl) {
    this.#platform = platform;
    this.#acl = acl;
  }

  #insecure(path: string, kind: FileKind, reason: string): AxiError {
    const fix =
      this.#platform !== "win32"
        ? `chmod 600 ${path}, owned by you, as a regular file rather than a symlink`
        : kind === "config"
          ? "re-run `ha-axi profile set` so ha-axi rewrites it with a protected DACL"
          : "replace it with a regular file readable only by you, not a link, junction or other reparse point";
    return new AxiError("CONFIG_INSECURE", `${path} ${reason}`, [`Fix: ${fix}`]);
  }

  read(path: string, kind: FileKind): string | undefined {
    let before;
    try {
      before = lstatSync(path);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return undefined;
      throw this.#insecure(path, kind, `cannot be inspected (${errnoCode(error) ?? "unknown error"})`);
    }
    if (before.isSymbolicLink()) throw this.#insecure(path, kind, "is a symlink or reparse point");
    if (!before.isFile()) throw this.#insecure(path, kind, "is not a regular file");
    if (this.#platform === "win32") return readFileSync(path, "utf8");
    const mask = kind === "config" ? 0o022 : 0o077;
    if (before.uid !== process.getuid?.()) throw this.#insecure(path, kind, "is not owned by the current user");
    if ((before.mode & mask) !== 0) throw this.#insecure(path, kind, `is accessible by group or other (mode ${(before.mode & 0o777).toString(8)})`);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      if (opened.ino !== before.ino || opened.dev !== before.dev) throw this.#insecure(path, kind, "changed while it was being read");
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  }

  verify(path: string, kind: FileKind): Protection {
    if (this.#platform !== "win32") return "posix-owner-and-mode";
    if (!this.#acl.verify(path)) throw this.#insecure(path, kind, "does not carry a protected DACL for the current user, SYSTEM and Administrators only");
    return "windows-dacl-verified";
  }

  write(path: string, content: string): void {
    const directory = dirname(path);
    const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (this.#platform === "win32") this.#acl.restrict(directory, true);
      else chmodSync(directory, 0o700);
      const fd = openSync(temporary, "wx", 0o600);
      try {
        if (this.#platform === "win32") this.#acl.restrict(temporary, false);
        else fchmodSync(fd, 0o600);
        writeFileSync(fd, content);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.#rename(temporary, path);
      if (this.#platform !== "win32") {
        const dir = openSync(directory, constants.O_RDONLY);
        try {
          fsyncSync(dir);
        } finally {
          closeSync(dir);
        }
      }
    } catch (error) {
      if (error instanceof AxiError) throw error;
      throw this.#insecure(path, "config", `could not be written privately (${errnoCode(error) ?? "unknown error"})`);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  #rename(from: string, to: string): void {
    const deadline = Date.now() + 1000;
    for (;;) {
      try {
        renameSync(from, to);
        return;
      } catch (error) {
        const retryable = ["EPERM", "EBUSY", "EACCES"].includes(errnoCode(error) ?? "");
        if (this.#platform !== "win32" || !retryable || Date.now() >= deadline) throw error;
        pause(50);
      }
    }
  }
}
