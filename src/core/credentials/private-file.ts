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
  writeSync,
} from "node:fs";
import { basename, dirname, join, win32 } from "node:path";
import { AxiError, errnoCode } from "./errors.ts";

export type Acl = {
  checkPath(path: string): void;
  restrict(path: string, directory: boolean): void;
  verify(path: string, directory?: boolean): boolean;
};
export type FileKind = "config" | "secret";

const CHECK_PATH =
  "$ErrorActionPreference='Stop'; $path=[IO.Path]::GetFullPath($env:HA_AXI_ACL_PATH); " +
  "$paths=[Collections.Generic.Stack[string]]::new(); " +
  "for ($entry=$path; $entry; $entry=[IO.Path]::GetDirectoryName($entry)) { $paths.Push($entry) }; " +
  "foreach ($entry in $paths) { " +
  "try { $attrs=[IO.File]::GetAttributes($entry) } catch [IO.FileNotFoundException],[IO.DirectoryNotFoundException] { break }; " +
  "if ($attrs -band [IO.FileAttributes]::ReparsePoint) { exit 2 } }; ";

const TRUSTEES = "$allowed=@([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544'); ";
const FILE_ITEM = "$directory=$env:HA_AXI_ACL_KIND -eq 'directory'; $item=if ($directory) { [IO.DirectoryInfo]::new($path) } else { [IO.FileInfo]::new($path) }; ";

const RESTRICT =
  FILE_ITEM + TRUSTEES +
  "$acl=if ($directory) { [System.Security.AccessControl.DirectorySecurity]::new() } else { [System.Security.AccessControl.FileSecurity]::new() }; " +
  "$acl.SetAccessRuleProtection($true,$false); " +
  "$inherit=if ($directory) { [System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' } else { [System.Security.AccessControl.InheritanceFlags]::None }; " +
  "foreach ($id in $allowed) { $sid=[System.Security.Principal.SecurityIdentifier]::new($id); " +
  "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl',$inherit,'None','Allow')) }; " +
  "$item.SetAccessControl($acl)";

const VERIFY =
  FILE_ITEM + TRUSTEES +
  "$acl=$item.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access); " +
  "$rules=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])); " +
  "if (-not $acl.AreAccessRulesProtected) { 'unprotected'; return }; " +
  "foreach ($rule in $rules) { if ($rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or " +
  "$rule.FileSystemRights -ne 'FullControl' -or ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -or " +
  "$allowed -notcontains $rule.IdentityReference.Value) { 'unprotected'; return } }; " +
  "foreach ($id in $allowed) { if ($rules.IdentityReference.Value -notcontains $id) { 'unprotected'; return } }; 'protected'";

function powershell(script: string, path: string, directory = false): string {
  const systemRoot = process.env["SystemRoot"];
  if (systemRoot === undefined || !/^[a-z]:[\\/]/i.test(systemRoot)) throw new Error("Windows SystemRoot is unavailable");
  return execFileSync(
    win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(CHECK_PATH + script, "utf16le").toString("base64")],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { SystemRoot: systemRoot, HA_AXI_ACL_PATH: path, HA_AXI_ACL_KIND: directory ? "directory" : "file" } },
  );
}

export const windowsAcl: Acl = {
  checkPath(path) {
    powershell("", path);
  },
  restrict(path, directory) {
    powershell(RESTRICT, path, directory);
  },
  verify(path, directory) {
    return powershell(VERIFY, path, directory).trim() === "protected";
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

  read(path: string, kind: FileKind, verify = false): string | undefined {
    let before;
    try {
      if (this.#platform === "win32") this.#acl.checkPath(path);
      try {
        before = lstatSync(path);
      } catch (error) {
        if (errnoCode(error) === "ENOENT") return undefined;
        throw error;
      }
      if (before.isSymbolicLink()) throw this.#insecure(path, kind, "is a symlink or reparse point");
      if (!before.isFile()) throw this.#insecure(path, kind, "is not a regular file");
      if (this.#platform === "win32") {
        if (verify) this.#verify(path, kind);
        return readFileSync(path, "utf8");
      }
      const mask = kind === "config" ? 0o022 : 0o077;
      if (before.uid !== process.getuid?.()) throw this.#insecure(path, kind, "is not owned by the current user");
      if ((before.mode & 0o400) === 0) throw this.#insecure(path, kind, "is not readable by its owner");
      if ((before.mode & mask) !== 0) throw this.#insecure(path, kind, `is accessible by group or other (mode ${(before.mode & 0o777).toString(8)})`);
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd);
        if (opened.ino !== before.ino || opened.dev !== before.dev) throw this.#insecure(path, kind, "changed while it was being read");
        return readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (error instanceof AxiError) throw error;
      throw this.#insecure(path, kind, `cannot be read privately (${errnoCode(error) ?? "path or access check failed"})`);
    }
  }

  #verify(path: string, kind: FileKind, directory = false): void {
    try {
      if (this.#acl.verify(path, directory)) return;
    } catch {
      throw this.#insecure(path, kind, "could not be checked for a protected DACL or reparse points");
    }
    throw this.#insecure(path, kind, "does not carry a protected DACL granting FullControl to the current user, SYSTEM and Administrators only");
  }

  #directory(directory: string, defaultDirectory: boolean, create: boolean, durable = false): boolean {
    const windows = this.#platform === "win32";
    if (windows) this.#acl.checkPath(directory);
    const firstCreated = create ? mkdirSync(directory, { recursive: true, mode: 0o700 }) : undefined;
    const created = firstCreated !== undefined;
    const parent = lstatSync(directory, { throwIfNoEntry: false });
    if (parent === undefined && !create) return false;
    if (parent === undefined || !parent.isDirectory()) throw this.#insecure(directory, "config", "is not a regular directory");
    if (windows) {
      if (defaultDirectory || created) this.#acl.restrict(directory, true);
      else this.#verify(directory, "config", true);
    } else {
      if (parent.uid !== process.getuid?.()) throw this.#insecure(directory, "config", "is not owned by the current user");
      if (defaultDirectory || created) chmodSync(directory, 0o700);
      else if ((parent.mode & 0o022) !== 0) throw this.#insecure(directory, "config", "is writable by group or other");
      if (durable && firstCreated !== undefined) {
        const existingParent = dirname(firstCreated);
        for (let path = dirname(directory); ; path = dirname(path)) {
          this.#syncDirectory(path);
          if (path === existingParent) break;
        }
      }
    }
    return true;
  }

  ensureDirectory(directory: string, defaultDirectory: boolean): void {
    try {
      this.#directory(directory, defaultDirectory, true, true);
    } catch (error) {
      if (error instanceof AxiError) throw error;
      throw this.#insecure(directory, "config", `could not be created privately (${errnoCode(error) ?? "unknown error"})`);
    }
  }

  append(path: string, defaultDirectory: boolean, line: string): void {
    const windows = this.#platform === "win32";
    let fd: number | undefined;
    try {
      const directory = dirname(path);
      this.#directory(directory, defaultDirectory, true, true);
      const before = lstatSync(path, { throwIfNoEntry: false });
      if (before?.isSymbolicLink() === true) throw this.#insecure(path, "secret", "is a symlink or reparse point");
      if (before !== undefined && !before.isFile()) throw this.#insecure(path, "secret", "is not a regular file");
      fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | (windows ? 0 : constants.O_NOFOLLOW), 0o600);
      const opened = fstatSync(fd);
      if (windows) {
        if (before === undefined) this.#acl.restrict(path, false);
        else this.#verify(path, "secret");
      } else {
        if (opened.uid !== process.getuid?.()) throw this.#insecure(path, "secret", "is not owned by the current user");
        if ((opened.mode & 0o077) !== 0) throw this.#insecure(path, "secret", `is accessible by group or other (mode ${(opened.mode & 0o777).toString(8)})`);
      }
      const record = Buffer.from(opened.size > 0 ? `\n${line}` : line, "utf8");
      if (writeSync(fd, record) !== record.byteLength) throw this.#insecure(path, "secret", "could not be appended privately (short write)");
      fsyncSync(fd);
      if (!windows) this.#syncDirectory(directory);
    } catch (error) {
      if (error instanceof AxiError) throw error;
      throw this.#insecure(path, "secret", `could not be appended privately (${errnoCode(error) ?? "unknown error"})`);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  update(path: string, defaultDirectory: boolean, content: () => string, create = true): void {
    const directory = dirname(path);
    const temporary = join(directory, `.${basename(path)}.tmp`);
    let fd: number | undefined;
    let ownsTemporary = false;
    try {
      const windows = this.#platform === "win32";
      if (!this.#directory(directory, defaultDirectory, create)) return void content();
      fd = openSync(temporary, "wx", 0o600);
      ownsTemporary = true;
      if (windows) this.#acl.restrict(temporary, false);
      else fchmodSync(fd, 0o600);
      writeFileSync(fd, content());
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      this.#rename(temporary, path);
      ownsTemporary = false;
      if (!windows) this.#syncDirectory(directory);
    } catch (cause) {
      let error = cause;
      try {
        if (fd !== undefined) closeSync(fd);
      } catch (cleanupError) {
        error ??= cleanupError;
      }
      try {
        if (ownsTemporary) rmSync(temporary, { force: true });
      } catch (cleanupError) {
        error ??= cleanupError;
      }
      if (error instanceof AxiError) throw error;
      if (errnoCode(error) === "EEXIST" && !ownsTemporary) {
        throw this.#insecure(path, "config", `could not be updated because ${temporary} already exists`);
      }
      throw this.#insecure(path, "config", `could not be written privately (${errnoCode(error) ?? "unknown error"})`);
    }
  }

  writePrivate(path: string, defaultDirectory: boolean, content: string): void {
    const directory = dirname(path);
    const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
    let fd: number | undefined;
    let ownsTemporary = false;
    try {
      const windows = this.#platform === "win32";
      this.#directory(directory, defaultDirectory, true, true);
      const existing = lstatSync(path, { throwIfNoEntry: false });
      if (existing?.isSymbolicLink() === true) throw this.#insecure(path, "secret", "is a symlink or reparse point");
      if (existing !== undefined && !existing.isFile()) throw this.#insecure(path, "secret", "is not a regular file");
      fd = openSync(temporary, "wx", 0o600);
      ownsTemporary = true;
      if (windows) this.#acl.restrict(temporary, false);
      else fchmodSync(fd, 0o600);
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      this.#rename(temporary, path);
      ownsTemporary = false;
      if (!windows) this.#syncDirectory(directory);
    } catch (cause) {
      let error = cause;
      try {
        if (fd !== undefined) closeSync(fd);
      } catch (cleanupError) {
        error ??= cleanupError;
      }
      try {
        if (ownsTemporary) rmSync(temporary, { force: true });
      } catch (cleanupError) {
        error ??= cleanupError;
      }
      if (error instanceof AxiError) throw error;
      throw this.#insecure(path, "secret", `could not be written privately (${errnoCode(error) ?? "unknown error"})`);
    }
  }

  remove(path: string): void {
    try {
      const existing = lstatSync(path, { throwIfNoEntry: false });
      if (existing === undefined || existing.isSymbolicLink() || !existing.isFile()) return;
      rmSync(path, { force: true });
    } catch {
      return;
    }
  }

  #syncDirectory(directory: string): void {
    const dir = openSync(directory, constants.O_RDONLY);
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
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
