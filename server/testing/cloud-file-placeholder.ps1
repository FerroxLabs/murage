# Create a dehydrated NTFS Cloud Files fixture in a disposable sync root.
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [switch]$Unregister
)
$ErrorActionPreference = 'Stop'
$Root = [IO.Path]::GetFullPath($Root)
$temp = [IO.Path]::GetTempPath().TrimEnd([IO.Path]::DirectorySeparatorChar)
if ([IO.Path]::GetDirectoryName($Root) -ne $temp -or [IO.Path]::GetFileName($Root) -cnotmatch '^murage-t25-sync-[a-zA-Z0-9]{6}$') {
  throw 'Cloud Files fixture root must be a dedicated temporary directory'
}
$receipt = Join-Path $Root '.murage-cloud-file-fixture'
if ($Unregister) {
  if (-not (Test-Path -LiteralPath $receipt -PathType Leaf)) { throw 'Cloud Files fixture receipt is missing' }
} elseif (([IO.File]::GetAttributes($Root) -band [IO.FileAttributes]::ReparsePoint) -or @(Get-ChildItem -LiteralPath $Root -Force).Count) {
  throw 'Cloud Files fixture root must be empty and local'
}
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;

public static class CloudFileFixture {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Registration {
        public uint Size;
        public string Name, Version;
        public IntPtr RootIdentity;
        public uint RootIdentitySize;
        public IntPtr FileIdentity;
        public uint FileIdentitySize;
        public Guid ProviderId;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Policies {
        public uint Size;
        public ushort Hydration, HydrationModifier, Population, PopulationModifier;
        public uint InSync, HardLink, PlaceholderManagement;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct FileMetadata {
        public long Created, Accessed, Written, Changed;
        public uint Attributes;
        public long FileSize;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Placeholder {
        public string Name;
        public FileMetadata Metadata;
        public IntPtr Identity;
        public uint IdentitySize, Flags;
        public int Result;
        public long Usn;
    }

    [DllImport("cldapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int CfRegisterSyncRoot(string root, ref Registration registration, ref Policies policies, uint flags);
    [DllImport("cldapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int CfCreatePlaceholders(string directory, ref Placeholder file, uint count, uint flags, out uint created);
    [DllImport("cldapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int CfUnregisterSyncRoot(string root);

    static void Check(int result, string call) {
        if (result < 0) throw new IOException(call + " failed with HRESULT 0x" + result.ToString("X8"));
    }

    public static void Remove(string root) {
        Check(CfUnregisterSyncRoot(root), "CfUnregisterSyncRoot");
    }

    public static void Create(string root) {
        var registration = new Registration { Size = (uint)Marshal.SizeOf(typeof(Registration)), Name = "Murage test fixture", Version = "1" };
        // Full hydration supports files with absent contents. Always-full population keeps directory enumeration local.
        var policies = new Policies { Size = (uint)Marshal.SizeOf(typeof(Policies)), Hydration = 2, Population = 3 };
        Check(CfRegisterSyncRoot(root, ref registration, ref policies, 0), "CfRegisterSyncRoot");
        var identity = Marshal.AllocHGlobal(1);
        try {
            var directory = Directory.CreateDirectory(Path.Combine(root, "murage-t25-cloud-fixture"));
            Marshal.WriteByte(identity, 1);
            long now = DateTime.UtcNow.ToFileTimeUtc();
            var file = new Placeholder {
                Name = "murage-t25-cloud.cjs",
                Metadata = new FileMetadata { Created = now, Accessed = now, Written = now, Changed = now, Attributes = 128, FileSize = 32 },
                Identity = identity, IdentitySize = 1, Flags = 2
            };
            uint created;
            Check(CfCreatePlaceholders(directory.FullName, ref file, 1, 0, out created), "CfCreatePlaceholders");
            Check(file.Result, "Cloud placeholder");
            if (created != 1) throw new IOException("Windows did not create the cloud placeholder");
        } catch {
            Remove(root);
            throw;
        } finally {
            Marshal.FreeHGlobal(identity);
        }
    }
}
'@
if ($Unregister) {
  [CloudFileFixture]::Remove($Root)
} else {
  [CloudFileFixture]::Create($Root)
  try { [IO.File]::Open($receipt, [IO.FileMode]::CreateNew).Dispose() }
  catch { [CloudFileFixture]::Remove($Root); throw }
}
