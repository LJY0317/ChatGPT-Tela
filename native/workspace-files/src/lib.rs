//! Filesystem identity primitive shared with the detached operation owner.
use cap_std::fs::Metadata;
#[cfg(unix)]
use cap_std::fs::MetadataExt;
#[cfg(windows)]
use cap_primitives::fs::_WindowsByHandle;
use std::io;

pub fn identity(metadata: &Metadata) -> io::Result<(String, String)> {
    #[cfg(unix)]
    {
        Ok((metadata.dev().to_string(), metadata.ino().to_string()))
    }
    #[cfg(windows)]
    {
        metadata
            .volume_serial_number()
            .zip(metadata.file_index())
            .map(|(device, inode)| (device.to_string(), inode.to_string()))
            .ok_or_else(|| io::Error::from(io::ErrorKind::Unsupported))
    }
    #[cfg(not(any(unix, windows)))]
    {
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }
}
