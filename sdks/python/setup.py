from pathlib import Path
from runpy import run_path

from setuptools import setup, find_packages

setup(
    name="keepsave",
    version=run_path(str(Path(__file__).parent / "keepsave" / "_version.py"))["__version__"],
    description="KeepSave Python SDK - Secure environment variable storage for AI Agents",
    packages=find_packages(),
    python_requires=">=3.9",
    classifiers=[
        "Programming Language :: Python :: 3",
        "License :: OSI Approved :: MIT License",
        "Operating System :: OS Independent",
    ],
)
