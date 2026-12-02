import json
import os
import posixpath
import sys
import yaml


class HaYamlError(Exception):
    pass


def normalize_path(path: str) -> str:
    cleaned = path.replace("\\", "/").strip()
    if cleaned.startswith("/"):
        raise HaYamlError(f"Absolute include path is not allowed: {path}")
    normalized = posixpath.normpath(cleaned)
    if normalized == ".." or normalized.startswith("../"):
        raise HaYamlError(f"Include path escapes config directory: {path}")
    if normalized == ".":
        return ""
    return normalized


def resolve_relative(current_dir: str, rel_path: str) -> str:
    cleaned = rel_path.replace("\\", "/").strip()
    if cleaned.startswith("/"):
        raise HaYamlError(f"Absolute include path is not allowed: {rel_path}")
    joined = posixpath.join(current_dir, cleaned) if current_dir else cleaned
    normalized = posixpath.normpath(joined)
    if normalized == ".." or normalized.startswith("../"):
        raise HaYamlError(f"Include path escapes config directory: {rel_path}")
    if normalized == ".":
        return ""
    return normalized


def assert_no_ambiguous_yaml_stem(files: dict[str, str], target_path: str) -> None:
    if target_path.endswith(".yaml"):
        sibling = f"{target_path[:-5]}.yml"
    elif target_path.endswith(".yml"):
        sibling = f"{target_path[:-4]}.yaml"
    else:
        return
    if sibling in files:
        raise HaYamlError(f"Ambiguous YAML include: both {target_path} and {sibling} exist")


def find_yaml_files(files: dict[str, str], directory: str) -> list[str]:
    prefix = f"{directory}/" if directory else ""
    matched: list[str] = []
    seen_stems: dict[tuple[str, str], str] = {}
    for key in sorted(files):
        if prefix and not key.startswith(prefix):
            continue
        rel = key[len(prefix):] if prefix else key
        parts = rel.split("/")
        if any(part.startswith(".") for part in parts):
            continue
        if key.endswith(".yaml") or key.endswith(".yml"):
            base = posixpath.basename(key)
            stem = base[:-5] if base.endswith(".yaml") else base[:-4]
            parent = posixpath.dirname(key)
            stem_key = (parent, stem)
            if stem_key in seen_stems:
                raise HaYamlError(
                    f"Ambiguous YAML include in {directory or '.'}: multiple files share stem '{stem}' ({seen_stems[stem_key]} and {key})"
                )
            seen_stems[stem_key] = key
            matched.append(key)
    return matched


def load_secrets(files: dict[str, str], current_dir: str) -> dict[str, object]:
    search_dir = current_dir
    while True:
        candidate = f"{search_dir}/secrets.yaml" if search_dir else "secrets.yaml"
        if candidate in files:
            try:
                parsed = yaml.load(files[candidate], Loader=yaml.SafeLoader)
            except yaml.YAMLError as err:
                raise HaYamlError(f"Invalid YAML in {candidate}: {err}") from err
            if parsed is None:
                return {}
            if not isinstance(parsed, dict):
                raise HaYamlError(f"{candidate} must be a mapping")
            return parsed
        if not search_dir:
            return {}
        search_dir = posixpath.dirname(search_dir)


def load_yaml_file(
    files: dict[str, str],
    file_path: str,
    visited: frozenset[str],
    allow_ha_tags: bool,
) -> object:
    if file_path in visited:
        raise HaYamlError(f"Circular YAML include detected: {file_path}")
    if file_path not in files:
        raise HaYamlError(f"Referenced YAML file not found in backup archive: {file_path}")
    content = files[file_path]
    next_visited = visited | {file_path}
    current_dir = posixpath.dirname(file_path)

    if not allow_ha_tags:
        try:
            return yaml.load(content, Loader=yaml.SafeLoader)
        except yaml.YAMLError as err:
            raise HaYamlError(f"Failed to parse {file_path} as plain YAML: {err}") from err

    class HaSafeLoader(yaml.SafeLoader):
        pass

    def require_scalar_str(loader: yaml.SafeLoader, node: yaml.Node, tag: str) -> str:
        if not isinstance(node, yaml.ScalarNode):
            raise HaYamlError(f"{tag} in {file_path} must be a scalar string")
        value = loader.construct_scalar(node)
        if not isinstance(value, str) or not value.strip():
            raise HaYamlError(f"{tag} in {file_path} must be a non-empty string")
        return value.strip()

    def construct_include(loader: yaml.SafeLoader, node: yaml.Node) -> object:
        rel = require_scalar_str(loader, node, "!include")
        target = resolve_relative(current_dir, rel)
        assert_no_ambiguous_yaml_stem(files, target)
        return load_yaml_file(files, target, next_visited, True)

    def construct_include_dir_list(loader: yaml.SafeLoader, node: yaml.Node) -> object:
        rel = require_scalar_str(loader, node, "!include_dir_list")
        target_dir = resolve_relative(current_dir, rel)
        result: list[object] = []
        for path in find_yaml_files(files, target_dir):
            loaded = load_yaml_file(files, path, next_visited, True)
            if loaded is not None:
                result.append(loaded)
        return result

    def construct_include_dir_merge_list(loader: yaml.SafeLoader, node: yaml.Node) -> object:
        rel = require_scalar_str(loader, node, "!include_dir_merge_list")
        target_dir = resolve_relative(current_dir, rel)
        result: list[object] = []
        for path in find_yaml_files(files, target_dir):
            loaded = load_yaml_file(files, path, next_visited, True)
            if loaded is None:
                continue
            if not isinstance(loaded, list):
                raise HaYamlError(f"!include_dir_merge_list target {path} is not a list")
            result.extend(loaded)
        return result

    def construct_include_dir_named(loader: yaml.SafeLoader, node: yaml.Node) -> object:
        rel = require_scalar_str(loader, node, "!include_dir_named")
        target_dir = resolve_relative(current_dir, rel)
        result: dict[str, object] = {}
        seen_names: dict[str, str] = {}
        for path in find_yaml_files(files, target_dir):
            loaded = load_yaml_file(files, path, next_visited, True)
            base = posixpath.basename(path)
            name = base[:-5] if base.endswith(".yaml") else base[:-4]
            if name in seen_names:
                raise HaYamlError(
                    f"Ambiguous !include_dir_named stem '{name}': both {seen_names[name]} and {path} map to '{name}'"
                )
            seen_names[name] = path
            result[name] = loaded
        return result

    def construct_include_dir_merge_named(loader: yaml.SafeLoader, node: yaml.Node) -> object:
        rel = require_scalar_str(loader, node, "!include_dir_merge_named")
        target_dir = resolve_relative(current_dir, rel)
        result: dict[str, object] = {}
        for path in find_yaml_files(files, target_dir):
            loaded = load_yaml_file(files, path, next_visited, True)
            if loaded is None:
                continue
            if not isinstance(loaded, dict):
                raise HaYamlError(f"!include_dir_merge_named target {path} is not a mapping")
            for key, val in loaded.items():
                if key in result:
                    raise HaYamlError(f"Ambiguous !include_dir_merge_named key '{key}' in {path}: duplicate key already defined")
                result[key] = val
        return result

    def construct_secret(loader: yaml.SafeLoader, node: yaml.Node) -> object:
        secret_name = require_scalar_str(loader, node, "!secret")
        secrets = load_secrets(files, current_dir)
        if secret_name not in secrets:
            raise HaYamlError(f"Secret '{secret_name}' referenced in {file_path} not found in secrets.yaml")
        secret_val = secrets[secret_name]
        if isinstance(secret_val, (int, float)) and not isinstance(secret_val, bool):
            return secret_val
        if isinstance(secret_val, str) and secret_val.strip():
            return "__ha_secret__"
        return ""

    def construct_env_var(loader: yaml.SafeLoader, node: yaml.Node) -> object:
        raw = require_scalar_str(loader, node, "!env_var")
        parts = raw.split(" ", 1)
        var_name = parts[0]
        if len(parts) == 2:
            return parts[1]
        if var_name in os.environ:
            return "__ha_env_var__"
        raise HaYamlError(f"Environment variable '{var_name}' referenced in {file_path} has no default and is unset")

    def construct_input(loader: yaml.SafeLoader, node: yaml.Node) -> object:
        input_name = require_scalar_str(loader, node, "!input")
        return f"__ha_input_{input_name}__"

    HaSafeLoader.add_constructor("!include", construct_include)
    HaSafeLoader.add_constructor("!include_dir_list", construct_include_dir_list)
    HaSafeLoader.add_constructor("!include_dir_merge_list", construct_include_dir_merge_list)
    HaSafeLoader.add_constructor("!include_dir_named", construct_include_dir_named)
    HaSafeLoader.add_constructor("!include_dir_merge_named", construct_include_dir_merge_named)
    HaSafeLoader.add_constructor("!secret", construct_secret)
    HaSafeLoader.add_constructor("!env_var", construct_env_var)
    HaSafeLoader.add_constructor("!input", construct_input)

    try:
        return yaml.load(content, Loader=HaSafeLoader)
    except HaYamlError:
        raise
    except yaml.YAMLError as err:
        raise HaYamlError(f"Failed to parse {file_path}: {err}") from err


class HaSafeLineDumper(yaml.SafeDumper):
    pass


def represent_none(dumper: yaml.SafeDumper, _data: object) -> yaml.ScalarNode:
    return dumper.represent_scalar("tag:yaml.org,2002:null", "")


HaSafeLineDumper.add_representer(type(None), represent_none)


def ha_dump(data: object) -> str:
    return yaml.dump(
        data,
        Dumper=HaSafeLineDumper,
        allow_unicode=True,
        default_flow_style=False,
        sort_keys=False,
    )


def has_valid_id(entry: dict[object, object]) -> bool:
    if "id" not in entry:
        return False
    val = entry["id"]
    if isinstance(val, str):
        return len(val.strip()) > 0
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return True
    return False


def verify_domain_value_ids(value: object, domain: str, source: str, case_id: str) -> None:
    if value is None:
        return
    if isinstance(value, dict):
        items: list[object] = [value]
    elif isinstance(value, list):
        items = value
    else:
        raise HaYamlError(f"Refused {case_id}: stored {domain} config in {source} is not a list or mapping")

    for index, item in enumerate(items, start=1):
        if not isinstance(item, dict):
            raise HaYamlError(
                f"Refused {case_id}: stored {domain} in {source} (entry #{index}) is not a mapping"
            )
        if not has_valid_id(item):
            raise HaYamlError(
                f"Refused {case_id}: stored {domain} in {source} (entry #{index}) lacks an id; upsert would rewrite it with a generated UUID"
            )


def inspect_domain_from_mapping(
    mapping: dict[object, object],
    domain: str,
    source_prefix: str,
    case_id: str,
) -> None:
    for raw_key, value in mapping.items():
        if not isinstance(raw_key, str):
            continue
        if raw_key == domain or raw_key.startswith(f"{domain} "):
            verify_domain_value_ids(value, domain, f"{source_prefix} ({raw_key})", case_id)


def inspect_backup(files: dict[str, str], domain: str, case_id: str) -> dict[str, object]:
    if "configuration.yaml" not in files:
        raise HaYamlError(f"Refused {case_id}: backup archive is missing configuration.yaml")
    assert_no_ambiguous_yaml_stem(files, "configuration.yaml")

    config = load_yaml_file(files, "configuration.yaml", frozenset(), True)
    if config is None:
        config = {}
    if not isinstance(config, dict):
        raise HaYamlError(f"Refused {case_id}: configuration.yaml is not a YAML mapping")

    if domain in ("automation", "scene"):
        inspect_domain_from_mapping(config, domain, "configuration.yaml", case_id)
        ha_section = config.get("homeassistant")
        if ha_section is not None:
            if not isinstance(ha_section, dict):
                raise HaYamlError(f"Refused {case_id}: homeassistant section in configuration.yaml is not a mapping")
            packages = ha_section.get("packages")
            if packages is not None:
                if not isinstance(packages, dict):
                    raise HaYamlError(f"Refused {case_id}: homeassistant.packages in configuration.yaml is not a mapping")
                for pkg_name, pkg_cfg in packages.items():
                    if pkg_cfg is None:
                        continue
                    if not isinstance(pkg_cfg, dict):
                        raise HaYamlError(
                            f"Refused {case_id}: package '{pkg_name}' in configuration.yaml is not a mapping"
                        )
                    inspect_domain_from_mapping(pkg_cfg, domain, f"package:{pkg_name}", case_id)

    target_file = f"{domain}s.yaml"
    if target_file not in files:
        raise HaYamlError(
            f"Refused {case_id}: target file {target_file} is missing from the pre-write backup archive"
        )
    assert_no_ambiguous_yaml_stem(files, target_file)

    stored_text = files[target_file]
    parsed_target = load_yaml_file(files, target_file, frozenset(), False)

    if domain in ("automation", "scene"):
        normalized_data: object = [] if parsed_target is None else parsed_target
        if not isinstance(normalized_data, list):
            raise HaYamlError(f"Refused {case_id}: {target_file} is not a YAML list")
        verify_domain_value_ids(normalized_data, domain, target_file, case_id)
        entry_ids = [str(item["id"]) for item in normalized_data]
    else:
        normalized_data = {} if parsed_target is None else parsed_target
        if not isinstance(normalized_data, dict):
            raise HaYamlError(f"Refused {case_id}: {target_file} is not a YAML mapping")
        for key, val in normalized_data.items():
            if not isinstance(key, str) or not isinstance(val, dict):
                raise HaYamlError(f"Refused {case_id}: {target_file} entry '{key}' is not a valid script mapping")
        entry_ids = list(normalized_data.keys())

    dumped = ha_dump(normalized_data)
    if dumped != stored_text:
        raise HaYamlError(
            f"Refused {case_id}: {target_file} does not round-trip byte-identically through Home Assistant's YAML dumper"
        )

    return {
        "ok": True,
        "targetFile": target_file,
        "entryIds": entry_ids,
        "storedText": stored_text,
    }


def main() -> None:
    try:
        payload = json.load(sys.stdin)
        mode = payload.get("mode")
        if mode == "inspect":
            result = inspect_backup(payload["files"], payload["domain"], payload["caseId"])
            json.dump(result, sys.stdout)
        elif mode == "dump":
            dumped = ha_dump(payload["data"])
            json.dump({"ok": True, "dumped": dumped}, sys.stdout)
        else:
            raise HaYamlError(f"Unknown mode: {mode}")
    except HaYamlError as err:
        json.dump({"ok": False, "error": str(err)}, sys.stdout)
    except Exception as err:
        json.dump({"ok": False, "error": f"YAML inspection failed: {err}"}, sys.stdout)


if __name__ == "__main__":
    main()
