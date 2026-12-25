FROM rust:1.98.0-bookworm
COPY forge_math.rs /opt/forge/forge_math.rs
RUN mkdir -p /opt/forge/lib && rustc --edition=2024 --crate-type=rlib --crate-name forge_math -O /opt/forge/forge_math.rs -o /opt/forge/lib/libforge_math.rlib
