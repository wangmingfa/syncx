///|
/// cli 装配的忽略规则同源性:.syncxignore 现读一次后,rules 与 rules_lines
/// 必须都来自那份行 —— 判定函数和回溯清理指纹漂移出两套来源是最难查的
/// 「规则改了但旧文件还在同步」形态。

async test "cli 装配:磁盘忽略行同时喂给 rules 与 rules_lines" {
  let root = @fs.tmpdir(prefix="syncx-mb-cli-ignore-")
  @fs.write_file("\{root}/.syncxignore", "build/\n# 注释行\n") catch {
    _ => panic()
  }
  let config = @core.parse_config(
    "{\"sharedFolders\":[{\"path\":\"\{root}\",\"id\":\"f1\"}]}",
  )
  let lines = load_ignore_lines_map(config)
  let specs = build_folder_specs("\{root}/cfg", config, lines)
  assert_eq(specs.length(), 1)
  assert_true(specs[0].rules.is_ignored("build/a.o", false))
  assert_false(specs[0].rules.is_ignored("src/a.txt", false))
  assert_true(specs[0].rules_lines.contains("build/"))
}
