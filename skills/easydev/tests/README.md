# 维护材料总览

`tests/` 仅用于维护 EasyDev 相关脚本门禁，不随技能运行时安装，均不消耗模型调用。

## 运行

pytest 用例已纳入仓库唯一门禁，在仓库根目录执行：

```bash
bash scripts/check.sh
```

## 目录结构

```text
tests/
├── README.md                    # 维护材料总览
├── test_models_config.py        # scripts/models.py 的 schema/validator 与解析（pytest；被测 models.py 零第三方依赖）
└── test_skill_version.py        # scripts/skill_version.py 的版本提取门禁（PyYAML）
```

仓库级门禁（格式、版本一致性、链接与锚点、清单与生成规则一致性、规则总量棘轮，以及 `ledger` / `install` / `bench` / hook / `easyagy` / `easydev` 的 pytest）均由根目录 `bash scripts/check.sh` 覆盖；安装契约测试位于 [scripts/test_install.py](../../scripts/test_install.py)。版本历史见 [CHANGELOG](../CHANGELOG.md)。
