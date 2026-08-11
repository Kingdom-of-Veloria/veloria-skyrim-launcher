use std::{collections::BTreeMap, fs, io::Cursor, path::Path};

use sha2::{Digest, Sha256};
use tempfile::tempdir;
use veloria_launcher_lib::{
    manifest::{PrerequisiteBundle, PrerequisiteBundleFile},
    package_install::{install_package_from_bytes, PackageInstallErrorCode},
    prerequisites::{
        inspect_prerequisites_with, GateState, PrerequisiteInput, VersionMetadataReader,
    },
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const CLIENT: &str = "Data/Platform/Plugins/skymp5-client.js";
const SETTINGS: &str = "Data/Platform/Plugins/skymp5-client-settings.txt";
const NOTICE: &str = "Data/Veloria/Licenses/SkyMP.txt";

struct Versions;
impl VersionMetadataReader for Versions {
    fn product_version(&self, executable: &Path) -> Option<String> {
        match executable.file_name()?.to_str()? {
            "SkyrimSE.exe" => Some("1.6.1170".to_owned()),
            "skse64_loader.exe" => Some("2.2.6".to_owned()),
            "SkyrimPlatform.dll" => Some("2.9.0".to_owned()),
            _ => None,
        }
    }
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn archive(files: &BTreeMap<&str, &[u8]>) -> Vec<u8> {
    let mut bytes = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut bytes);
        for (path, payload) in files {
            zip.start_file(
                *path,
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
            )
            .unwrap();
            std::io::Write::write_all(&mut zip, payload).unwrap();
        }
        zip.finish().unwrap();
    }
    bytes.into_inner()
}

fn bundle(bytes: &[u8], files: &BTreeMap<&str, &[u8]>) -> PrerequisiteBundle {
    PrerequisiteBundle {
        component_id: "skymp-client".to_owned(),
        version: "d85f18d8".to_owned(),
        download_url: "http://127.0.0.1:33081/packages/skymp-client.zip".to_owned(),
        redistribution: "gpl-3.0".to_owned(),
        source_revision: "d85f18d808f877401c4e20484d2c2f6f73cf9caa".to_owned(),
        source_url: "https://github.com/skyrim-multiplayer/skymp".to_owned(),
        archive_sha256: digest(bytes),
        archive_size: bytes.len() as u64,
        files: files
            .iter()
            .map(|(path, payload)| PrerequisiteBundleFile {
                path: (*path).to_owned(),
                size: payload.len() as u64,
                sha256: digest(payload),
            })
            .collect(),
    }
}

fn layout(root: &Path, plugins: &Path) {
    fs::create_dir_all(root.join("Data/SKSE/Plugins")).unwrap();
    fs::create_dir_all(root.join("Data/Platform/Distribution")).unwrap();
    fs::create_dir_all(root.join("Data/Platform/Modules")).unwrap();
    fs::create_dir_all(root.join("Data/Platform/UI")).unwrap();
    fs::write(root.join("SkyrimSE.exe"), b"runtime").unwrap();
    fs::write(root.join("skse64_loader.exe"), b"skse").unwrap();
    fs::write(
        root.join("Data/SKSE/Plugins/versionlib-1-6-1170-0.bin"),
        b"address",
    )
    .unwrap();
    fs::write(root.join("Data/SKSE/Plugins/EngineFixes.dll"), b"fixes").unwrap();
    fs::write(
        root.join("Data/SKSE/Plugins/SkyrimPlatform.dll"),
        b"platform",
    )
    .unwrap();
    fs::write(
        root.join("Data/Platform/Modules/skyrimPlatform.ts"),
        b"platform-module",
    )
    .unwrap();
    fs::write(root.join("Data/Platform/UI/index.html"), b"platform-ui").unwrap();
    fs::write(root.join("Data/Open Cities Skyrim.esp"), b"open-cities").unwrap();
    fs::write(
        plugins,
        b"*Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n",
    )
    .unwrap();
}

#[test]
fn offline_scan_install_rescan_and_bad_package_preserve_existing_files() {
    let game = tempdir().unwrap();
    let profile = tempdir().unwrap();
    let plugins = profile.path().join("plugins.txt");
    layout(game.path(), &plugins);
    let input = || PrerequisiteInput {
        game_root: game.path(),
        plugin_list: &plugins,
        expected_skyrim: "1.6.1170",
        expected_skse: "2.2.6",
    };
    let before = inspect_prerequisites_with(&input(), &Versions);
    assert_eq!(before.gate("skymp-client").state, GateState::Missing);
    assert_eq!(before.gate("skymp-settings").state, GateState::Missing);

    let files = BTreeMap::from([
        (CLIENT, b"client".as_slice()),
        (SETTINGS, b"settings".as_slice()),
        (NOTICE, b"SkyMP GPL-3.0".as_slice()),
    ]);
    let bytes = archive(&files);
    install_package_from_bytes(game.path(), &bundle(&bytes, &files), &bytes).unwrap();
    let ready = inspect_prerequisites_with(&input(), &Versions);
    assert_eq!(ready.gate("skymp-client").state, GateState::Ready);
    assert_eq!(ready.gate("skymp-settings").state, GateState::Ready);

    let preserved = fs::read(game.path().join(CLIENT)).unwrap();
    let mut tampered = bundle(&bytes, &files);
    tampered.archive_sha256 = "00".repeat(32);
    assert_eq!(
        install_package_from_bytes(game.path(), &tampered, &bytes)
            .unwrap_err()
            .code(),
        PackageInstallErrorCode::DownloadDigestMismatch,
    );
    assert_eq!(fs::read(game.path().join(CLIENT)).unwrap(), preserved);
    assert_eq!(
        inspect_prerequisites_with(&input(), &Versions)
            .gate("skymp-client")
            .state,
        GateState::Ready
    );
}
