import * as firebase from "firebase";
import "firebase/firestore";
import "firebase/functions";
import firebaseConfig from "./firebaseConfig";

// Initialize Firebase
firebase.initializeApp(firebaseConfig);

const db = firebase.firestore();

// cloud functions (stripe). region must match functions/index.js
const functions = firebase
  .app()
  .functions(process.env.REACT_APP_FIREBASE_FUNCTIONS_REGION || "asia-southeast1");
if (process.env.REACT_APP_FUNCTIONS_EMULATOR_URL) {
  // for local testing with the emulator
  functions.useFunctionsEmulator(process.env.REACT_APP_FUNCTIONS_EMULATOR_URL);
}

// server calculates the price and creates the order + payment intent
async function createPaymentIntent(restaurantId, cartItemsList) {
  const itemIds = cartItemsList.map((item) => item.id);
  const result = await functions.httpsCallable("createPaymentIntent")({
    restaurantId,
    itemIds,
  });
  return result.data;
}

// refunds automatically if already paid
async function cancelOrder(orderId) {
  const result = await functions.httpsCallable("cancelOrder")({ orderId });
  return result.data;
}

// restaurant side. both order copies move together, server checks the transition
async function updateOrderStatus(orderId, customerId, status) {
  const result = await functions.httpsCallable("updateOrderStatus")({
    orderId,
    customerId,
    status,
  });
  return result.data;
}

function updateUserProfile(userDetails) {
  return new Promise((resolve, reject) => {
    const {
      userUid,
      userName,
      userEmail,
      userCity,
      userCountry,
      userGender,
      userAge,
      userProfileImage,  // This should be a File object if updating the image
      isRestaurant,
      typeOfFood,
      restaurantDescription,
      userFavorites,
    } = userDetails;

    // Authenticate first to ensure that only the current logged-in user can update their profile
    const user = firebase.auth().currentUser;
    if (!user || user.uid !== userUid) {
      reject("Unauthorized to update profile");
      return;
    }

    // Handling image upload if a new image is provided
    if (userProfileImage && userProfileImage instanceof File) {
      const storageRef = firebase.storage().ref().child(`userProfileImage/${userUid}/` + userProfileImage.name);
      storageRef.put(userProfileImage).then((snapshot) => {
        snapshot.ref.getDownloadURL().then((downloadURL) => {
          updateUserDetailsInFirestore(userUid, { ...userDetails, userProfileImageUrl: downloadURL })
            .then(resolve)
            .catch(reject);
        }).catch(error => reject("Failed to get download URL: " + error.message));
      }).catch(error => reject("Image upload failed: " + error.message));
    } else {
      // Update details directly if no image upload is needed
      updateUserDetailsInFirestore(userUid, userDetails)
        .then(resolve)
        .catch(reject);
    }
  });
}

function updateUserDetailsInFirestore(userUid, userDetails) {
  const { userPassword, ...safeUserDetails } = userDetails; // the password belongs in Auth, never in Firestore
  return db.collection("users").doc(userUid).update(safeUserDetails);
}

function uploadProfileImage(uid, userProfileImage) {
  return new Promise((resolve) => {
    if (!userProfileImage) {
      resolve(""); // no image chosen, sign-up still proceeds
      return;
    }
    firebase
      .storage()
      .ref()
      .child(`userProfileImage/${uid}/` + userProfileImage.name)
      .put(userProfileImage)
      .then((url) => url.ref.getDownloadURL())
      .then((userProfileImageUrl) => resolve(userProfileImageUrl))
      .catch((error) => {
        console.log("Profile image upload failed, continuing without it:", error.message); // never block sign-up on storage
        resolve("");
      });
  });
}


function signUp(userDetails) {
  return new Promise((resolve, reject) => {
    const {
      userName,
      userEmail,
      userCity,
      userCountry,
      userGender,
      userAge,
      userProfileImage,
      isRestaurant,
      typeOfFood,
      restaurantDescription,
      userFavorites, // Add favourites array to userDetails
    } = userDetails;
    firebase
      .auth()
      .createUserWithEmailAndPassword(
        userDetails.userEmail,
        userDetails.userPassword
      )
      .then((success) => {
        let user = firebase.auth().currentUser;
        var uid;
        if (user != null) {
          uid = user.uid;
        }
        uploadProfileImage(uid, userProfileImage).then((userProfileImageUrl) => {
          const userDetailsForDb = {
            userName: userName,
            userEmail: userEmail,
            userCity: userCity,
            userCountry: userCountry,
            userGender: userGender,
            userAge: userAge,
            userUid: uid,
            isRestaurant: isRestaurant,
            userProfileImageUrl: userProfileImageUrl,
            typeOfFood: typeOfFood,
            restaurantDescription: restaurantDescription,
            userFavorites: userFavorites, // Include favourites array in userDetailsForDb
          };
          db.collection("users")
            .doc(uid)
            .set(userDetailsForDb)
            .then((docRef) => {
              // console.log("Document written with ID: ", docRef.id);
              if (userDetailsForDb.isRestaurant) {
                userDetails.propsHistory.push("/order-requests");
                resolve(userDetailsForDb);
              } else {
                userDetails.propsHistory.push("/");
                resolve(userDetailsForDb);
              }
            })
            .catch(function (error) {
              console.error("Error adding document: ", error);
              reject(error);
            });
        });
      })
      .catch((error) => {
        var errorMessage = error.message;
        console.log("Error in Authentication", errorMessage);
        reject(errorMessage);
      });
  });
}

function logIn(userLoginDetails) {
  return new Promise((resolve, reject) => {
    const { userLoginEmail, userLoginPassword } = userLoginDetails;
    firebase
      .auth()
      .signInWithEmailAndPassword(userLoginEmail, userLoginPassword)
      .then((success) => {
        db.collection("users")
          .doc(success.user.uid)
          .get()
          .then((snapshot) => {
            if (snapshot.data().isRestaurant) {
              userLoginDetails.propsHistory.push("/order-requests");
              resolve(success);
            } else {
              userLoginDetails.propsHistory.push("/");
              resolve(success);
            }
          });
      })
      .catch((error) => {
        // Provide a more user-friendly error message
        reject("Invalid username or password. Please try again.");
      });
  });
}

function addItem(itemDetails) {
  const { itemTitle, itemIngredients, itemPrice, itemImage, chooseItemType } =
    itemDetails;
  return new Promise((resolve, reject) => {
    let user = firebase.auth().currentUser;
    var uid;
    if (user != null) {
      uid = user.uid;
    }
    firebase
      .storage()
      .ref()
      .child(`itemImage/${uid}/` + itemImage.name)
      .put(itemImage)
      .then((url) => {
        url.ref
          .getDownloadURL()
          .then((success) => {
            const itemImageUrl = success;
            console.log(itemImageUrl);
            const itemDetailsForDb = {
              itemTitle: itemTitle,
              itemIngredients: itemIngredients,
              itemPrice: itemPrice,
              itemImageUrl: itemImageUrl,
              chooseItemType: chooseItemType,
              availability : true,
              // userUid: uid,
            };
            db.collection("users")
              .doc(uid)
              .collection("menuItems")
              .add(itemDetailsForDb)
              .then((docRef) => {
                // console.log("Document written with ID: ", docRef.id);
                // itemDetails.propsHistory.push("/my-foods");
                resolve("Successfully added food item");
              })
              .catch(function (error) {
                let errorMessage = error.message;
                reject(errorMessage);
                // console.error("Error adding document: ", error);
              });
          })
          .catch((error) => {
            // Handle Errors here.
            let errorMessage = error.message;
            console.log("Error in getDownloadURL function", errorMessage);
            reject(errorMessage);
          });
      })
      .catch((error) => {
        // Handle Errors here.
        let errorCode = error.code;
        let errorMessage = error.message;
        console.log("Error in Image Uploading", errorMessage);
        reject(errorMessage);
      });
  });
}

export default firebase;
export {
  signUp,
  logIn,
  addItem,
  updateUserProfile,
  createPaymentIntent,
  cancelOrder,
  updateOrderStatus,
};
