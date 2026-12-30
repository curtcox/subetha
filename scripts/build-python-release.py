"""Build SubEtha's Python release artifacts and verify wheel dependency resolution."""

import argparse
from pathlib import Path
import subprocess
import sys
import tempfile
import tomllib
import venv


ROOT = Path(__file__).resolve().parent.parent
SDK = ROOT / "sdk/python"
GATEWAYS = [ROOT / "gateways" / name for name in ("mqtt", "meshtastic", "reticulum")]
CHECK_IMPORTS = """
from importlib.metadata import distribution
import sys

from subetha import Client

distribution("subetha-sdk")
scripts = distribution(sys.argv[1]).entry_points.select(group="console_scripts")
assert callable(Client), "The SDK must remain importable as subetha"
assert scripts and all(callable(script.load()) for script in scripts), "Missing gateway CLI"
"""


def project_name(project: Path) -> str:
    return tomllib.loads((project / "pyproject.toml").read_text(encoding="utf-8"))["project"]["name"]


def built_wheel(output: Path, name: str) -> Path:
    wheels = list(output.glob(f"{name.replace('-', '_')}-*.whl"))
    if len(wheels) != 1:
        raise ValueError(f"Expected one wheel for {name} in {output}, found {len(wheels)}")
    return wheels[0]


def verify_gateway(gateway: Path, name: str, wheelhouse: Path, environment: Path) -> None:
    venv.create(environment, with_pip=True, symlinks=sys.platform != "win32")
    python = environment / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    pip = [str(python), "-m", "pip", "--isolated"]
    subprocess.run(
        [*pip, "install", "--no-index", "--find-links", str(wheelhouse), str(gateway)],
        check=True,
    )
    subprocess.run([*pip, "check"], check=True)
    subprocess.run([str(python), "-I", "-c", CHECK_IMPORTS, name], check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="Directory for the four projects' sdists and wheels")
    output = parser.parse_args().output.resolve()
    for project in [SDK, *GATEWAYS]:
        subprocess.run(
            [sys.executable, "-m", "build", str(project), "--outdir", str(output)],
            check=True,
        )

    sdk = built_wheel(output, "subetha-sdk")
    with tempfile.TemporaryDirectory(prefix="subetha-wheel-check-") as temp:
        root = Path(temp)
        wheelhouse = root / "wheelhouse"
        # Resolve third-party runtime dependencies using our local SDK wheel.
        # Gateway resolution below is offline and can only select from these wheels.
        subprocess.run(
            [
                sys.executable, "-m", "pip", "download", "--only-binary=:all:",
                "--dest", str(wheelhouse), str(sdk),
            ],
            check=True,
        )
        for project in GATEWAYS:
            name = project_name(project)
            verify_gateway(built_wheel(output, name), name, wheelhouse, root / name)


if __name__ == "__main__":
    main()
