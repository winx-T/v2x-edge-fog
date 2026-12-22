"""Point d'entree : PYTHONPATH=src python -m api [--port 8000] [--host 127.0.0.1] [--dashboard DIR]"""
import argparse

import uvicorn

from api import create_app


def main():
    ap = argparse.ArgumentParser(description="API + flux temps reel du tableau de bord V2X")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--dashboard", default=None,
                    help="dossier de l'export statique du tableau de bord (defaut : v2x-dashboard/out)")
    args = ap.parse_args()
    uvicorn.run(create_app(dashboard_dir=args.dashboard), host=args.host, port=args.port,
                log_level="warning")


if __name__ == "__main__":
    main()
