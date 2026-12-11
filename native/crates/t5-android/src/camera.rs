//! The back camera as a stream of grey frames (the Y plane of YUV 4:2:0), for QR scanning.
//! NDK Camera2 into an AImageReader; no Java.

use std::ffi::{CStr, c_void};
use std::ptr::null_mut;

use ndk_sys as ffi;

#[link(name = "camera2ndk")]
unsafe extern "C" {}

pub use crate::qr::Frame;

pub struct Camera {
    manager: *mut ffi::ACameraManager,
    device: *mut ffi::ACameraDevice,
    reader: *mut ffi::AImageReader,
    container: *mut ffi::ACaptureSessionOutputContainer,
    output: *mut ffi::ACaptureSessionOutput,
    target: *mut ffi::ACameraOutputTarget,
    request: *mut ffi::ACaptureRequest,
    session: *mut ffi::ACameraCaptureSession,
    /// Clockwise degrees to turn a frame upright.
    rotation: i32,
    // The callbacks must outlive the device and session.
    _device_callbacks: Box<ffi::ACameraDevice_StateCallbacks>,
    _session_callbacks: Box<ffi::ACameraCaptureSession_stateCallbacks>,
}

unsafe extern "C" fn device_state(_: *mut c_void, _: *mut ffi::ACameraDevice) {}
unsafe extern "C" fn device_error(_: *mut c_void, _: *mut ffi::ACameraDevice, _: i32) {}
unsafe extern "C" fn session_state(_: *mut c_void, _: *mut ffi::ACameraCaptureSession) {}

const WIDTH: i32 = 1280;
const HEIGHT: i32 = 720;

fn check(status: ffi::camera_status_t, what: &str) -> Result<(), String> {
    if status.0 == 0 {
        Ok(())
    } else {
        Err(format!("Camera: {what} failed ({})", status.0))
    }
}

impl Camera {
    /// Opens the back camera (or the first one); needs the CAMERA permission.
    pub fn open() -> Result<Self, String> {
        unsafe {
            let manager = ffi::ACameraManager_create();
            let mut list: *mut ffi::ACameraIdList = null_mut();
            check(
                ffi::ACameraManager_getCameraIdList(manager, &mut list),
                "listing cameras",
            )?;
            let mut chosen: Option<(std::ffi::CString, i32)> = None;
            for index in 0..(*list).numCameras {
                let id = *(*list).cameraIds.add(index as usize);
                let mut metadata: *mut ffi::ACameraMetadata = null_mut();
                if ffi::ACameraManager_getCameraCharacteristics(manager, id, &mut metadata).0 != 0 {
                    continue;
                }
                let read = |tag: ffi::acamera_metadata_tag| {
                    let mut entry: ffi::ACameraMetadata_const_entry = std::mem::zeroed();
                    (ffi::ACameraMetadata_getConstEntry(metadata, tag.0, &mut entry).0 == 0
                        && entry.count > 0)
                        .then(|| entry)
                };
                let back = read(ffi::acamera_metadata_tag::ACAMERA_LENS_FACING)
                    .is_some_and(|entry| *entry.data.u8_ == 1);
                let rotation = read(ffi::acamera_metadata_tag::ACAMERA_SENSOR_ORIENTATION)
                    .map_or(0, |entry| *entry.data.i32_);
                ffi::ACameraMetadata_free(metadata);
                if chosen.is_none() || back {
                    chosen = Some((CStr::from_ptr(id).to_owned(), rotation));
                }
                if back {
                    break;
                }
            }
            ffi::ACameraManager_deleteCameraIdList(list);
            let Some((id, rotation)) = chosen else {
                ffi::ACameraManager_delete(manager);
                return Err("This phone has no camera.".into());
            };

            let mut reader: *mut ffi::AImageReader = null_mut();
            if ffi::AImageReader_new(
                WIDTH,
                HEIGHT,
                ffi::AIMAGE_FORMATS::AIMAGE_FORMAT_YUV_420_888.0 as i32,
                4,
                &mut reader,
            )
            .0 != 0
            {
                ffi::ACameraManager_delete(manager);
                return Err("Camera: no image reader.".into());
            }
            let mut window: *mut ffi::ANativeWindow = null_mut();
            ffi::AImageReader_getWindow(reader, &mut window);

            let mut device_callbacks = Box::new(ffi::ACameraDevice_StateCallbacks {
                context: null_mut(),
                onDisconnected: Some(device_state),
                onError: Some(device_error),
            });
            let session_callbacks = Box::new(ffi::ACameraCaptureSession_stateCallbacks {
                context: null_mut(),
                onClosed: Some(session_state),
                onReady: Some(session_state),
                onActive: Some(session_state),
            });
            let mut camera = Camera {
                manager,
                device: null_mut(),
                reader,
                container: null_mut(),
                output: null_mut(),
                target: null_mut(),
                request: null_mut(),
                session: null_mut(),
                rotation,
                _device_callbacks: Box::new(*device_callbacks),
                _session_callbacks: Box::new(*session_callbacks),
            };
            check(
                ffi::ACameraManager_openCamera(
                    manager,
                    id.as_ptr(),
                    &mut *device_callbacks,
                    &mut camera.device,
                ),
                "opening the camera",
            )?;
            check(
                ffi::ACaptureSessionOutputContainer_create(&mut camera.container),
                "output container",
            )?;
            check(
                ffi::ACaptureSessionOutput_create(window, &mut camera.output),
                "output",
            )?;
            check(
                ffi::ACaptureSessionOutputContainer_add(camera.container, camera.output),
                "adding the output",
            )?;
            check(
                ffi::ACameraDevice_createCaptureRequest(
                    camera.device,
                    ffi::ACameraDevice_request_template::TEMPLATE_PREVIEW,
                    &mut camera.request,
                ),
                "capture request",
            )?;
            check(
                ffi::ACameraOutputTarget_create(window, &mut camera.target),
                "target",
            )?;
            check(
                ffi::ACaptureRequest_addTarget(camera.request, camera.target),
                "adding the target",
            )?;
            check(
                ffi::ACameraDevice_createCaptureSession(
                    camera.device,
                    camera.container,
                    &*session_callbacks,
                    &mut camera.session,
                ),
                "capture session",
            )?;
            check(
                ffi::ACameraCaptureSession_setRepeatingRequest(
                    camera.session,
                    null_mut(),
                    1,
                    &mut camera.request,
                    null_mut(),
                ),
                "starting the preview",
            )?;
            camera._device_callbacks = device_callbacks;
            camera._session_callbacks = session_callbacks;
            Ok(camera)
        }
    }

    /// The newest frame since the last call, upright.
    pub fn frame(&mut self) -> Option<Frame> {
        unsafe {
            let mut image: *mut ffi::AImage = null_mut();
            if ffi::AImageReader_acquireLatestImage(self.reader, &mut image).0 != 0
                || image.is_null()
            {
                return None;
            }
            let (mut width, mut height, mut stride, mut length) = (0, 0, 0, 0);
            let mut data: *mut u8 = null_mut();
            ffi::AImage_getWidth(image, &mut width);
            ffi::AImage_getHeight(image, &mut height);
            ffi::AImage_getPlaneRowStride(image, 0, &mut stride);
            ffi::AImage_getPlaneData(image, 0, &mut data, &mut length);
            let frame = (!data.is_null() && width > 0 && height > 0).then(|| {
                let plane = std::slice::from_raw_parts(data, length as usize);
                rotate(
                    plane,
                    width as usize,
                    height as usize,
                    stride as usize,
                    self.rotation,
                )
            });
            ffi::AImage_delete(image);
            frame
        }
    }
}

/// Copies a grey plane, turned clockwise by `rotation` degrees.
fn rotate(plane: &[u8], width: usize, height: usize, stride: usize, rotation: i32) -> Frame {
    let at = |x: usize, y: usize| plane.get(y * stride + x).copied().unwrap_or(0);
    let mut luma = Vec::with_capacity(width * height);
    let (out_width, out_height) = match rotation {
        90 | 270 => (height, width),
        _ => (width, height),
    };
    for y in 0..out_height {
        for x in 0..out_width {
            luma.push(match rotation {
                90 => at(y, height - 1 - x),
                180 => at(width - 1 - x, height - 1 - y),
                270 => at(width - 1 - y, x),
                _ => at(x, y),
            });
        }
    }
    Frame {
        width: out_width as u32,
        height: out_height as u32,
        luma,
    }
}

impl Drop for Camera {
    fn drop(&mut self) {
        unsafe {
            if !self.session.is_null() {
                ffi::ACameraCaptureSession_stopRepeating(self.session);
                ffi::ACameraCaptureSession_close(self.session);
            }
            if !self.request.is_null() {
                ffi::ACaptureRequest_free(self.request);
            }
            if !self.target.is_null() {
                ffi::ACameraOutputTarget_free(self.target);
            }
            if !self.output.is_null() {
                ffi::ACaptureSessionOutput_free(self.output);
            }
            if !self.container.is_null() {
                ffi::ACaptureSessionOutputContainer_free(self.container);
            }
            if !self.device.is_null() {
                ffi::ACameraDevice_close(self.device);
            }
            ffi::AImageReader_delete(self.reader);
            ffi::ACameraManager_delete(self.manager);
        }
    }
}
