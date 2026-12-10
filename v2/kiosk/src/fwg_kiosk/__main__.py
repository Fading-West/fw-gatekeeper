"""Entry point: `fwg-kiosk --config PATH` (default /etc/fwg-kiosk/config.toml)."""

import argparse
import logging


def main() -> None:
    from .app import Kiosk
    from .config import load_config

    p = argparse.ArgumentParser(prog="fwg-kiosk")
    p.add_argument("--config", default="/etc/fwg-kiosk/config.toml")
    args = p.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s: %(message)s")
    kiosk = Kiosk(load_config(args.config))
    try:
        kiosk.run()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
