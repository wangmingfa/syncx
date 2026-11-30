///|
// 直发「保存到指定目录」的落点校验(Node `src/direct-save-path.ts` 同口径):
// 浏览器给的是 daemon 所在机器的绝对路径,因此一律在 daemon 侧用编译目标
// 平台判定,不能读浏览器 navigator。只校验目录、不创建目录 —— 写文件的事
// 交给 direct 服务在收齐并校验 sha256 之后做。
//
// 校验放在「确认接收」这一步,而且比「写之前再看一眼」严格 —— 提权只发生
// 一次,传输可能要几分钟,期间该目录完全可能被改成共享目录;落盘前再校验
// 一次并不能撤销「提权已发出去」这件事,所以干脆在这里就拒掉可疑位置:
// 直发文件永远不该落进会被同步的目录。

///|
/// 取 home 目录(Windows 看 USERPROFILE,其余看 HOME;拿不到 = 空串)。
fn save_home_dir() -> String {
  let win = platform_name() == "win32"
  let key = if win { "USERPROFILE" } else { "HOME" }
  @env.get_env_var(key).unwrap_or("")
}

///|
/// 系统目录按平台给一小组明确名单;不试图枚举所有可能危险的位置
/// (与 Node systemDirs / Rust system_dirs 同口径)。刻意不列 /var 与
/// /private:macOS 的 /tmp、/var/folders 都指向 /private/var,列了会把
/// 系统临时目录一起挡掉。
fn save_system_dirs() -> Array[String] {
  let home = save_home_dir()
  let ssh = if home != "" { join_save_path(home, ".ssh") } else { "" }
  if platform_name() == "win32" {
    let win = @env.get_env_var("SystemRoot").unwrap_or("C:\\Windows")
    let pf = @env.get_env_var("ProgramFiles").unwrap_or("C:\\Program Files")
    let pf86 = @env.get_env_var("ProgramFiles(x86)").unwrap_or(
      "C:\\Program Files (x86)",
    )
    let pd = @env.get_env_var("ProgramData").unwrap_or("C:\\ProgramData")
    let dirs : Array[String] = [win, pf, pf86, pd]
    if ssh != "" {
      dirs.push(ssh)
    }
    dirs
  } else {
    let dirs : Array[String] = [
      "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/opt", "/System", "/Library",
      "/proc", "/sys", "/dev", "/boot",
    ]
    if ssh != "" {
      dirs.push(ssh)
    }
    dirs
  }
}

///|
/// 路径拼接(校验层只在本机用,直接 `<a>/<b>`,两个分隔符都接受)。
fn join_save_path(a : String, b : String) -> String {
  if a == "" {
    b
  } else if a.has_suffix("/") || a.has_suffix("\\") {
    "\{a}\{b}"
  } else {
    "\{a}/\{b}"
  }
}

///|
/// 去尾部分隔符:根目录(`/`、`C:\`)的尾分隔符不算内容,剥掉才好判定。
fn strip_trailing_seps(path : String) -> String {
  let mut end = path.length()
  while end > 0 {
    let last = match path.get_char(end - 1) {
      Some(ch) => ch
      None => break
    }
    if last == '/' || last == '\\' {
      end -= 1
    } else {
      break
    }
  }
  if end == path.length() {
    path
  } else {
    path[:end].to_owned()
  }
}

///|
/// 路径是不是「磁盘/共享根」:POSIX `/`;Windows 盘符根 `C:\` 与 UNC
/// `\\server\share\`(Node `path.parse(path).root` 的对应物)。
fn is_disk_root(path : String) -> Bool {
  let body = strip_trailing_seps(path)
  if body == "/" {
    return true
  }
  if body.length() == 2 && body.get_char(1) == Some(':') {
    return true
  }
  if body.has_prefix("\\\\") || body.has_prefix("//") {
    let mut segments = 0
    for part in body.split("\\") {
      if part != "" {
        segments += 1
      }
    }
    if segments == 0 {
      for part in body.split("/") {
        if part != "" {
          segments += 1
        }
      }
    }
    return segments == 2
  }
  false
}

///|
/// 校验并规范化另存目录;不合法时返回 Err(中文文案,与 Node 同口径)。
/// `config_file` 为空(未装配)时跳过数据目录与共享目录两道闸 —— 仅测试场景。
async fn resolve_direct_save_dir(
  input : String,
  config_file : String,
) -> Result[String, String] {
  let raw = input.trim().to_owned()
  if raw == "" {
    return Err("保存目录格式不正确")
  }
  if !is_absolute_path(raw) {
    let example = if platform_name() == "win32" {
      "F:\\shared\\received"
    } else {
      "/home/me/Downloads"
    }
    return Err("请填写 daemon 所在机器的绝对路径,如 \{example}")
  }
  // realpath 一次拿定真实路径:符号链接指向共享目录时也必须被挡住。
  let abs = @fs.realpath(raw) catch {
    _ => return Err("目录不存在或无法访问")
  }
  let kind = @fs.kind(abs) catch {
    _ => return Err("目录不存在或无法访问")
  }
  if kind != @fs.FileKind::Directory {
    return Err("保存位置必须是目录")
  }
  let home = save_home_dir()
  if home != "" {
    let home_real = @fs.realpath(home) catch { _ => home }
    if abs == home_real {
      return Err(
        "不能保存到磁盘根目录或用户主目录本身,请选择一个子目录",
      )
    }
  }
  if is_disk_root(abs) {
    return Err(
      "不能保存到磁盘根目录或用户主目录本身,请选择一个子目录",
    )
  }
  if config_file != "" {
    let config_dir = config_dir_of(config_file)
    if config_dir != "" {
      let root = @fs.realpath(config_dir) catch { _ => config_dir }
      if path_within(abs, root) {
        return Err(
          "不能保存到 syncx 数据目录,请换一个普通目录",
        )
      }
    }
    let config = load_config(config_file)
    for folder in config.shared_folders {
      let root = @fs.realpath(folder.path) catch { _ => folder.path }
      if path_within(abs, root) {
        return Err(
          "不能保存到已共享目录或其子目录,那会产生同步冲突",
        )
      }
    }
  }
  for dir in save_system_dirs() {
    let root = @fs.realpath(dir) catch { _ => dir }
    if path_within(abs, root) {
      return Err("不能保存到系统目录,请选择用户自己的目录")
    }
  }
  Ok(abs)
}
